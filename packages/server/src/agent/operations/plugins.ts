import { resolveRisk, type PermissionLevel, type Risk } from "@note/protocol";
import { asRecord, named, requireId } from "./helpers.js";
import type { Operation, OperationContext, OperationDeps } from "./registry.js";

/**
 * The two operations that reach a plugin's own verbs (ADR 0035, §2.5, ADR 0023).
 *
 * Until now the agent's whole authority was platform-generic — six operations that knew about
 * containers and nothing about mail, wikis or calendars. These are the door to the rest, and the
 * reason the risk classes had to exist first: once `mail` is reachable at all, "there is no tool for
 * that" stops being the answer to "why can the assistant not send this", and something has to decide.
 * That something is the manifest, read through `resolveRisk`.
 *
 * **Both go to the plugin's service, over `/rpc`.** A capability's *browser* implementation (§2.5) is
 * not reachable from here and never will be — the capability registry is a thing that exists in a
 * page, and the server has no page. So a capability whose only implementation is a Vue component
 * answers "that plugin's service does not implement it", which is a true and actionable sentence. The
 * ones that matter here — the ones with side effects worth classifying — are service-side anyway,
 * because a side effect that reaches outside this deployment has to be (D4).
 *
 * **Both count against the turn's pull budget.** Not because every plugin call reaches the outside —
 * `literature.fromBibtex` parses a string and touches nothing — but because from here the platform
 * cannot tell which do, and the cautious direction is the one where a loop of eight service calls
 * stops to ask on the ninth rather than running for as long as the model finds it interesting
 * (ADR 0035). A read is never budgeted; this is about the ones that do something.
 */

/**
 * Arguments that turn a `write` capability into a `confirm` one, by capability name.
 *
 * One entry, and it is ADR 0035's worked example: `calendar.createEvent` writes an event, which is
 * ordinary, and takes an `invitees` list, which is a decision about who gets told. ADR 0029 keeps
 * writing a guest list separate from delivering to it — `contacts.sendInvitation` is `never` in every
 * mode — so this is not a way to send anything. It is the point at which the person should see the
 * names.
 *
 * A table rather than a rule, because there is no rule: `invitees` means this on a calendar event and
 * would mean nothing on a wiki page. When a second plugin needs one, the honest fix is a manifest
 * field, not a cleverer guess here.
 */
const escalatingArguments: Record<string, string[]> = {
    "calendar.createEvent": ["invitees"]
};

export function pluginOperations(deps: OperationDeps): Operation[] {
    return [
        {
            name: "invoke_capability",
            /**
             * `confirm` as the *declared* floor, raised or lowered per call by the manifest.
             *
             * The floor is what an unclassified capability gets, and this operation is a door to
             * capabilities that do not exist yet — including ones from plugins nobody in this
             * repository has written. `classify` reads the actual declaration and is usually more
             * permissive, which is the one direction {@link OperationRegistry.riskOf} does allow,
             * because it is the operation's own answer rather than a caller's.
             */
            risk: "confirm",
            description:
                "Call a capability a plugin publishes, through a container of the type that declares it. " +
                "The capabilities available on this instance are listed below with what each one does.",
            args: {
                type: "object",
                properties: {
                    containerId: { type: "string", description: "A container whose type declares the capability." },
                    capability: { type: "string", description: "The dotted name, e.g. calendar.createEvent." },
                    args: { type: "object", description: "The capability's own arguments.", additionalProperties: true }
                },
                required: ["containerId", "capability"]
            },
            result: { type: "object", properties: { capability: { type: "string" }, result: {} } },
            async classify(_ctx, args) {
                const found = await findCapability(deps, args);
                if (!found) {
                    // An unknown name is refused by `run` with a sentence that lists the real ones.
                    // Classified `confirm` rather than `never` so that the refusal is what the caller
                    // sees, instead of a gate refusing something that does not exist.
                    return "confirm";
                }
                const declared = resolveRisk(found.capability);
                const escalators = escalatingArguments[found.capability.name] ?? [];
                const supplied = asRecord(args.args);
                const touched = escalators.filter((name) => supplied[name] !== undefined);
                if (touched.length > 0) {
                    return "confirm";
                }
                return declared;
            },
            async describe(_ctx, args) {
                const found = await findCapability(deps, args);
                const what = found?.capability.description ?? String(args.capability ?? "a capability");
                return `${what} — on ${named(await titleOf(deps, String(args.containerId ?? "")))}`;
            },
            async run(ctx, args) {
                const containerId = requireId(args.containerId);
                const name = String(args.capability ?? "");
                const found = await findCapability(deps, args);
                if (!found) {
                    const available = await capabilityNames(deps);
                    throw new Error(
                        `No capability called "${name}" is published for that container's type. ` +
                            `Available: ${available.join(", ") || "none"}.`
                    );
                }
                const result = await callService(deps, ctx, {
                    containerId,
                    pluginId: found.descriptor.pluginId,
                    containerType: found.descriptor.type,
                    action: found.capability.name,
                    payload: asRecord(args.args)
                });
                return {
                    summary: `called ${name}`,
                    detail: describeResult(name, result),
                    value: { capability: name, result }
                };
            }
        },
        {
            name: "run_action",
            risk: "confirm",
            description:
                "Run one of a container type's own actions — the items in its context menu. Which actions " +
                "a container has comes from container_info; each one says what it does.",
            args: {
                type: "object",
                properties: {
                    containerId: { type: "string" },
                    action: { type: "string", description: "The action's id, from the list below." },
                    args: { type: "object", description: "The action's own arguments, if it takes any." }
                },
                required: ["containerId", "action"]
            },
            result: { type: "object", properties: { action: { type: "string" }, result: {} } },
            async classify(_ctx, args) {
                const found = await findAction(deps, args);
                return found ? resolveRisk({ name: found.action.id, risk: found.action.risk }) : "confirm";
            },
            async describe(_ctx, args) {
                const found = await findAction(deps, args);
                const what = found?.action.description ?? found?.action.name ?? String(args.action ?? "an action");
                return `${what} — on ${named(await titleOf(deps, String(args.containerId ?? "")))}`;
            },
            async run(ctx, args) {
                const containerId = requireId(args.containerId);
                const id = String(args.action ?? "");
                const found = await findAction(deps, args);
                if (!found) {
                    const available = (await actionsFor(deps, containerId)).map((action) => action.id);
                    throw new Error(
                        `That container has no action called "${id}". Available: ${available.join(", ") || "none"}.`
                    );
                }
                const result = await callService(deps, ctx, {
                    containerId,
                    pluginId: found.descriptor.pluginId,
                    containerType: found.descriptor.type,
                    action: found.action.id,
                    payload: asRecord(args.args),
                    permission: found.action.permission
                });
                return {
                    summary: `ran ${found.action.name}`,
                    detail: describeResult(found.action.name, result),
                    value: { action: id, result }
                };
            }
        }
    ];
}

/**
 * Every capability the agent may be told about, as a line for the operation's description.
 *
 * `never` ones are absent, not listed-and-refused. That is ADR 0035's word for the class, and it is
 * the difference between a model that does not know `mail.send` exists and one that knows and tries.
 */
export async function offeredCapabilities(deps: OperationDeps): Promise<string[]> {
    const lines: string[] = [];
    for (const descriptor of await deps.types.knownTypes()) {
        for (const capability of descriptor.capabilities) {
            if (resolveRisk(capability) === "never") {
                continue;
            }
            lines.push(
                `${capability.name} (on a ${descriptor.type})${capability.description ? `: ${capability.description}` : ""}`
            );
        }
    }
    return lines;
}

/** The same, for context-menu actions. */
export async function offeredActions(deps: OperationDeps): Promise<string[]> {
    const lines: string[] = [];
    for (const descriptor of await deps.types.knownTypes()) {
        for (const action of descriptor.actions) {
            if (resolveRisk({ name: action.id, risk: action.risk }) === "never") {
                continue;
            }
            lines.push(
                `${action.id} (on a ${descriptor.type}): ${action.description ?? action.name}` +
                    (action.confirm ? ` — asks: ${action.confirm}` : "")
            );
        }
    }
    return lines;
}

async function capabilityNames(deps: OperationDeps): Promise<string[]> {
    const names = new Set<string>();
    for (const descriptor of await deps.types.knownTypes()) {
        for (const capability of descriptor.capabilities) {
            if (resolveRisk(capability) !== "never") {
                names.add(capability.name);
            }
        }
    }
    return [...names];
}

async function actionsFor(deps: OperationDeps, containerId: string) {
    const row = await deps.containers.row(containerId).catch(() => undefined);
    const descriptor = row ? (await deps.types.ready()).get(row.type) : undefined;
    return (descriptor?.actions ?? []).filter(
        (action) => resolveRisk({ name: action.id, risk: action.risk }) !== "never"
    );
}

async function findCapability(deps: OperationDeps, args: Record<string, unknown>) {
    const name = String(args.capability ?? "");
    const containerId = typeof args.containerId === "string" ? args.containerId : "";
    const row = await deps.containers.row(containerId).catch(() => undefined);
    if (!row) {
        return undefined;
    }
    const descriptor = (await deps.types.ready()).get(row.type);
    const capability = descriptor?.capabilities.find((entry) => entry.name === name);
    return capability && descriptor ? { descriptor, capability } : undefined;
}

async function findAction(deps: OperationDeps, args: Record<string, unknown>) {
    const id = String(args.action ?? "");
    const containerId = typeof args.containerId === "string" ? args.containerId : "";
    const row = await deps.containers.row(containerId).catch(() => undefined);
    if (!row) {
        return undefined;
    }
    const descriptor = (await deps.types.ready()).get(row.type);
    const action = descriptor?.actions.find((entry) => entry.id === id);
    return action && descriptor ? { descriptor, action } : undefined;
}

async function titleOf(deps: OperationDeps, containerId: string): Promise<string> {
    const row = await deps.containers.row(containerId).catch(() => undefined);
    return row?.title ?? "";
}

/**
 * Forwards to the plugin's service, having spent one of the turn's pulls.
 *
 * The permission check is the platform's, on the container, exactly as it is for the same call from a
 * browser — the agent acts as the user and gets no shorter path (ADR 0009). What it *does* get that a
 * browser does not is the budget, because a person clicking a menu item eight times is a person who
 * meant to.
 */
async function callService(
    deps: OperationDeps,
    ctx: OperationContext,
    call: {
        containerId: string;
        pluginId: string;
        containerType: string;
        action: string;
        payload: Record<string, unknown>;
        permission?: PermissionLevel;
    }
): Promise<unknown> {
    await deps.acl.require(ctx.userId, call.containerId, call.permission ?? "edit");
    ctx.pulls.spend();
    return deps.plugins.callBackend(call.pluginId, {
        containerId: call.containerId,
        containerType: call.containerType,
        userId: ctx.userId,
        action: call.action,
        permission: call.permission ?? "edit",
        payload: call.payload
    });
}

/** A service answers with whatever it likes. This is what the model is told about it. */
function describeResult(name: string, result: unknown): string {
    if (result === undefined || result === null) {
        return `${name} completed.`;
    }
    if (typeof result === "string") {
        return `${name}: ${result.slice(0, 4000)}`;
    }
    return `${name}: ${JSON.stringify(result).slice(0, 4000)}`;
}

export type { Risk };
