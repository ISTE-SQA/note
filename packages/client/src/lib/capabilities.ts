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

/** name → provider. First registration wins; a duplicate name is a packaging bug, not a fallback. */
const providers = new Map<string, Provider>();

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

export function registerCapabilities(pluginId: string, containerType: string, capabilities: Capability[]): void {
    for (const capability of capabilities) {
        const existing = providers.get(capability.name);
        if (existing) {
            logger.warn(
                `capability "${capability.name}" is already provided by ${existing.pluginId}; ` +
                    `ignoring the declaration from ${pluginId}`
            );
            continue;
        }
        providers.set(capability.name, { pluginId, containerType, capability });
    }
}

export function unregisterCapabilitiesOf(pluginId: string): void {
    for (const [name, provider] of providers) {
        if (provider.pluginId === pluginId) {
            providers.delete(name);
        }
    }
}

/** Names currently resolvable, for the settings UI and for `CapabilityRegistry.list`. */
export function capabilityNames(): string[] {
    return [...providers.keys()].sort();
}

export function createCapabilityRegistry(caller: CapabilityCaller, openContext: ContainerContextFactory): CapabilityRegistry {
    return {
        async get(name: string): Promise<CapabilityHandle | undefined> {
            const provider = providers.get(name);
            if (!provider) {
                // Not an error: "is a calendar installed?" is a question plugins are meant to ask.
                logger.debug(`capability "${name}" requested by ${caller.pluginId} is not provided`);
                return undefined;
            }
            return {
                name,
                providerId: provider.pluginId,
                invoke: (args: unknown) => invoke(caller, provider, args, openContext)
            };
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
