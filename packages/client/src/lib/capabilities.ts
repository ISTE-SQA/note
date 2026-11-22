import { logger } from "@/lib/logger";
import type { Capability, CapabilityHandle, CapabilityRegistry, ContainerContext } from "@note/plugin-api";

/**
 * The cross-plugin capability registry (Note.md §2.5).
 *
 * Plugins never import each other. A container type *provides* capabilities by name; another plugin
 * *requests* one by name and gets back a handle, or `undefined`. Resolution through the platform
 * rather than through a module means a missing provider is a value to branch on instead of an import
 * that fails to load, and it gives the platform the one place where every cross-plugin call is logged
 * with both ids.
 *
 * **Why there is no permission check here.** A capability call ultimately reads or writes containers,
 * and it does so through the same `ApiClient` the user's own clicks go through — a frontend plugin
 * acts *as the user*, carrying the user's access token, so `requirePermission` on the server is the
 * check (Note.md §2.4.3, CLAUDE.md §4.2). Adding a second, client-side check here would be a
 * different implementation of the same rule, and the moment the two disagree the browser's copy is
 * the one that is wrong. What this module does enforce is that the provider is handed a context for a
 * container the caller could name, which the server then refuses to open if the user may not read it.
 */

interface Provider {
    pluginId: string;
    containerType: string;
    capability: Capability;
}

/**
 * name → the plugins that provide it, in registration order.
 *
 * **Several is not a bug for every capability.** It is for the ones with a single answer — two
 * plugins claiming `calendar.readInvitation` is a packaging mistake and `get` keeps taking the first,
 * as it always has. It is the whole point of the ones that gather: `contacts.search` is answered by
 * everything that knows people, and the answer is the union (§7.9). Which kind a name is, is decided
 * by the caller, through `get` or `all`.
 */
const providers = new Map<string, Provider[]>();

export interface CapabilityCaller {
    pluginId: string;
    /** The container the call originates from, when it originates from a rendered instance. */
    containerId?: string;
}

/**
 * Materialises a `ContainerContext` for the provider. Supplied by `state/plugins.ts` so that this
 * module stays free of the registry it would otherwise have to import in a cycle.
 */
export type ContainerContextFactory = (options: {
    pluginId: string;
    containerId: string;
}) => Promise<{ ctx: ContainerContext; dispose: () => void }>;

/**
 * Adds a plugin's capabilities for one of its container types to the registry. A plugin already providing a
 * name is not added again, so declaring it on two of its types still makes it one provider.
 */
export function registerCapabilities(pluginId: string, containerType: string, capabilities: Capability[]): void {
    for (const capability of capabilities) {
        const registered = providers.get(capability.name) ?? [];
        // The same plugin declaring it on two of its own container types is one provider, not two: a
        // caller asking every provider must not be told the same thing twice because mail happens to
        // publish `contacts.search` from both the account and the message.
        if (registered.some((provider) => provider.pluginId === pluginId)) {
            continue;
        }
        registered.push({ pluginId, containerType, capability });
        providers.set(capability.name, registered);
    }
}

/** Removes every capability a plugin provides, for when it is unloaded or reloaded. */
export function unregisterCapabilitiesOf(pluginId: string): void {
    for (const [name, registered] of providers) {
        const left = registered.filter((provider) => provider.pluginId !== pluginId);
        if (left.length === 0) {
            providers.delete(name);
        } else if (left.length !== registered.length) {
            providers.set(name, left);
        }
    }
}

/** Names currently resolvable, for the settings UI and for `CapabilityRegistry.list`. */
export function capabilityNames(): string[] {
    return [...providers.keys()].sort();
}

/**
 * How the registry waits for the plugins to finish loading before it answers "nobody provides that".
 *
 * Supplied by `state/plugins.ts`, which is the only thing that knows a load pass is running.
 */
export type SettleSignal = () => Promise<void>;

/**
 * The `CapabilityRegistry` one plugin sees: lookups wait for `settled` before answering that nobody
 * provides a name, and every handle it returns invokes the provider on the caller's behalf.
 */
export function createCapabilityRegistry(
    caller: CapabilityCaller,
    openContext: ContainerContextFactory,
    settled: SettleSignal = async () => undefined
): CapabilityRegistry {
    const handleFor = (name: string, provider: Provider): CapabilityHandle => ({
        name,
        providerId: provider.pluginId,
        invoke: (args: unknown) => invoke(caller, provider, args, openContext)
    });

    return {
        async get(name: string): Promise<CapabilityHandle | undefined> {
            // "Is a calendar installed?" has no honest answer while the plugins are still being
            // imported: they activate one after another, so a plugin asking at first paint would be
            // told no about a provider three imports away from existing. A chat message carrying an
            // invitation drew a file called `invite.ics` rather than the event for exactly that
            // reason — and only on a cold load, which is the worst kind of bug to be handed.
            if (!providers.has(name)) {
                await settled();
            }
            const [provider] = providers.get(name) ?? [];
            if (!provider) {
                // Not an error: "is a calendar installed?" is a question plugins are meant to ask.
                logger.debug(`capability "${name}" requested by ${caller.pluginId} is not provided`);
                return undefined;
            }
            return handleFor(name, provider);
        },

        async all(name: string): Promise<CapabilityHandle[]> {
            // The same wait, and it matters more here: `all` is asked by a picker that wants everybody,
            // so answering early does not fail loudly — it silently shows half the people.
            await settled();
            return (providers.get(name) ?? []).map((provider) => handleFor(name, provider));
        },

        async list(): Promise<string[]> {
            return capabilityNames();
        }
    };
}

async function invoke(
    caller: CapabilityCaller,
    provider: Provider,
    args: unknown,
    openContext: ContainerContextFactory
): Promise<unknown> {
    // Which container the provider runs against: whatever the caller named, falling back to the
    // caller's own container. Naming it in the arguments is how a mail message asks *a particular*
    // calendar to take an invitation; without one there is nothing to open and no sane default to
    // guess, so this is an error the caller can read rather than a silent no-op.
    const targetId = targetContainerId(args) ?? caller.containerId;
    if (!targetId) {
        throw new Error(
            `Capability "${provider.capability.name}" needs a target container: pass { containerId } in ` +
                `its arguments, or call it from a rendered container instance.`
        );
    }

    logger.info("capability invoked", {
        capability: provider.capability.name,
        caller: caller.pluginId,
        provider: provider.pluginId,
        containerId: targetId
    });

    // Opening the context fetches the container as the user. An unreadable one 403s here, which is
    // precisely the ACL check — performed once, on the server, by the only guard that does it.
    const opened = await openContext({ pluginId: provider.pluginId, containerId: targetId });
    try {
        return await provider.capability.invoke(args, opened.ctx);
    } finally {
        opened.dispose();
    }
}

function targetContainerId(args: unknown): string | undefined {
    if (typeof args === "object" && args !== null && "containerId" in args) {
        const value = (args as { containerId: unknown }).containerId;
        return typeof value === "string" ? value : undefined;
    }
    return undefined;
}
