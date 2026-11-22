import { escalate, resolveRisk, type PermissionLevel, type Risk } from "@note/protocol";
import type { ContainerTypeDescriptor } from "../../containers/registry.js";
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
 * **Both spend from the turn's pull budget, and the ninth asks.** ADR 0035 gives a turn eight bounded
 * pulls "after which the ninth is `confirm` and says why", because `history` in a loop is `fetchAll`
 * spelled slowly. What is budgeted is a call that *does* something: a capability or action the
 * manifest classifies `read` — `contacts.search` reading what is already mirrored,
 * `calendar.readInvitation` parsing text it was handed — contacts nobody and costs nothing, and
 * counting it would spend the allowance on the calls it exists to make cheap.
 *
 * `PullBudget` counted from the day it was written and **nothing read the count** until 2026-08-19,
 * which made it a number in a transcript rather than a bound — the exact shape the ADR names two
 * paragraphs above the one where it defines this: a bound that can be asked for repeatedly is not a
 * bound. {@link budgeted} is where it is now read.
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

/**
 * ADR 0035's ninth call: once the turn's pulls are spent, anything that would spend another asks.
 *
 * Applied to the *resolved* class rather than to the operation, so it can only ever raise — a `never`
 * stays `never`, and a `read` is returned untouched because it never spent anything to begin with.
 */
function budgeted(ctx: OperationContext, declared: Risk): Risk {
    if (declared === "read" || !ctx.pulls.exhausted) {
        return declared;
    }
    return escalate(declared, "confirm");
}

/** Why the approval says what it says, when the budget is what raised it. */
function budgetNote(ctx: OperationContext, declared: Risk): string {
    return declared !== "read" && ctx.pulls.exhausted
        ? ` — the ${ctx.pulls.spent + 1}th call to a plugin in this turn, past the ${ctx.pulls.limit} it is allowed without asking`
        : "";
}

/** The two dispatchers into a plugin's own verbs, classified per call from the manifest. */
export function pluginOperations(deps: OperationDeps): Operation[] {
    return [invokeCapabilityOperation(deps), runActionOperation(deps)];
}

/** What `invoke_capability` tells the model it does. `index.ts` appends the offered capabilities. */
const invokeCapabilityDescription =
    "Call a capability a plugin publishes, through a container of the type that declares it. " +
    "The capabilities available on this instance are listed below with what each one does.";

/** The arguments of `invoke_capability`: the container, the dotted capability name, its own arguments. */
const invokeCapabilityArgs: Record<string, unknown> = {
    type: "object",
    properties: {
        containerId: { type: "string", description: "A container whose type declares the capability." },
        capability: { type: "string", description: "The dotted name, e.g. calendar.createEvent." },
        args: { type: "object", description: "The capability's own arguments.", additionalProperties: true }
    },
    required: ["containerId", "capability"]
};

/**
 * The class of one `invoke_capability` call: the manifest's, raised to `confirm` by an escalating
 * argument (see {@link escalatingArguments}) and by a spent budget, and `confirm` for a name that
 * does not resolve.
 */
async function classifyCapability(
    deps: OperationDeps,
    ctx: OperationContext,
    args: Record<string, unknown>
): Promise<Risk> {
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
    return budgeted(ctx, declared);
}

/**
 * The capability an `invoke_capability` call names, or the refusal for one that cannot be called
 * from a turn — unknown, or browser-only — listing the names that can.
 */
async function callableCapability(
    deps: OperationDeps,
    args: Record<string, unknown>,
    name: string
): Promise<{ descriptor: ContainerTypeDescriptor; capability: ContainerTypeDescriptor["capabilities"][number] }> {
    const found = await findCapability(deps, args);
    if (!found) {
        const available = await capabilityNames(deps);
        throw new Error(
            `No capability called "${name}" is published for that container's type. ` +
                `Available: ${available.join(", ") || "none"}.`
        );
    }
    if (found.capability.browserOnly) {
        // It is not in the list above, so this is a name the model knew from somewhere
        // else. Saying where the code lives is the difference between "try again" and
        // "look for another way".
        const available = await capabilityNames(deps);
        throw new Error(
            `"${name}" is implemented in the browser and a turn has no page, so it cannot ` +
                `be called from here. Available: ${available.join(", ") || "none"}.`
        );
    }
    return found;
}

/** `invoke_capability`: a plugin's published capability, called on its service and classified by its manifest. */
function invokeCapabilityOperation(deps: OperationDeps): Operation {
    return {
        name: "invoke_capability",
        label: "Call a capability",
        /**
         * **`read` as the declared floor, and the manifest raises it.**
         *
         * These two are dispatchers, not operations: they have no class of their own, because
         * what a call costs is a fact about the capability it dispatches to. So the declaration
         * has to be the *least* this door can ever be, and `classify` — which reads the actual
         * manifest — supplies the rest. {@link OperationRegistry.riskOf} raises and never lowers
         * (ADR 0035: "a tool cannot decide a call is safer than its declaration"), so a floor of
         * `confirm` here would clamp every capability in the product to `confirm` no matter what
         * its author declared, and the classes would be computed and thrown away.
         *
         * Nothing is loosened by the low floor. A capability this instance cannot resolve — a
         * misspelling, a plugin that is not installed — is classified `confirm` by `classify`
         * below and refused by `run` with the list of real names; a `never` one is not in the
         * description at all and is classified `never` if asked for anyway.
         */
        risk: "read",
        description: invokeCapabilityDescription,
        args: invokeCapabilityArgs,
        result: { type: "object", properties: { capability: { type: "string" }, result: {} } },
        async classify(ctx, args) {
            return classifyCapability(deps, ctx, args);
        },
        async describe(ctx, args) {
            const found = await findCapability(deps, args);
            const what = found?.capability.description ?? String(args.capability ?? "a capability");
            const where = named(await titleOf(deps, String(args.containerId ?? "")));
            const given = argumentsInWords(asRecord(args.args));
            return (
                `${what} — on ${where}${given ? `. With ${given}` : ""}` +
                budgetNote(ctx, found ? resolveRisk(found.capability) : "confirm")
            );
        },
        async run(ctx, args) {
            const containerId = requireId(args.containerId);
            const name = String(args.capability ?? "");
            const found = await callableCapability(deps, args, name);
            const result = await callService(deps, ctx, {
                containerId,
                pluginId: found.descriptor.pluginId,
                containerType: found.descriptor.type,
                action: found.capability.name,
                payload: asRecord(args.args),
                declared: resolveRisk(found.capability)
            });
            return {
                summary: `called ${name}`,
                detail: describeResult(name, result),
                value: { capability: name, result }
            };
        }
    };
}

/** What `run_action` tells the model it does. `index.ts` appends the offered actions. */
const runActionDescription =
    "Run one of a container type's own actions — the items in its context menu. Which actions " +
    "a container has comes from container_info; each one says what it does.";

/** The arguments of `run_action`: the container, the action's id, its own arguments. */
const runActionArgs: Record<string, unknown> = {
    type: "object",
    properties: {
        containerId: { type: "string" },
        action: { type: "string", description: "The action's id, from the list below." },
        args: { type: "object", description: "The action's own arguments, if it takes any." }
    },
    required: ["containerId", "action"]
};

/** `run_action`: one of a container type's context-menu actions, called on its plugin's service. */
function runActionOperation(deps: OperationDeps): Operation {
    return {
        name: "run_action",
        label: "Run an action",
        /** The same floor, and the same reason: the manifest classifies the call, not this. */
        risk: "read",
        description: runActionDescription,
        args: runActionArgs,
        result: { type: "object", properties: { action: { type: "string" }, result: {} } },
        async classify(ctx, args) {
            const found = await findAction(deps, args);
            if (!found) {
                return "confirm";
            }
            return budgeted(ctx, resolveRisk({ name: found.action.id, risk: found.action.risk }));
        },
        async describe(ctx, args) {
            const found = await findAction(deps, args);
            const what = found?.action.description ?? found?.action.name ?? String(args.action ?? "an action");
            const where = named(await titleOf(deps, String(args.containerId ?? "")));
            const declared = found ? resolveRisk({ name: found.action.id, risk: found.action.risk }) : "confirm";
            return `${what} — on ${where}${budgetNote(ctx, declared)}`;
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
                permission: found.action.permission,
                declared: resolveRisk({ name: found.action.id, risk: found.action.risk })
            });
            return {
                summary: `ran ${found.action.name}`,
                detail: describeResult(found.action.name, result),
                value: { action: id, result }
            };
        }
    };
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
            // `never` is a policy — nobody may call this from a turn. `browserOnly` is a fact about
            // where the code is: `invoke_capability` goes to a service over `/rpc` and the server has
            // no page, so offering one is offering a door that answers "refused" and nothing else.
            if (resolveRisk(capability) === "never" || capability.browserOnly) {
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

/** The names a refusal may suggest instead: every capability that could actually be called from a turn. */
async function capabilityNames(deps: OperationDeps): Promise<string[]> {
    const names = new Set<string>();
    for (const descriptor of await deps.types.knownTypes()) {
        for (const capability of descriptor.capabilities) {
            // The same two exclusions the offered list makes: a name that would be refused is not an
            // answer to "what could I have called instead".
            if (resolveRisk(capability) !== "never" && !capability.browserOnly) {
                names.add(capability.name);
            }
        }
    }
    return [...names];
}

/** The type of the container with this id; nothing if there is no such container or no such type. */
async function descriptorOf(deps: OperationDeps, containerId: string): Promise<ContainerTypeDescriptor | undefined> {
    // Fails closed whatever the cause: no descriptor is classified `confirm` and refused by `run`.
    const row = await deps.containers.row(containerId).catch(() => undefined);
    return row ? (await deps.types.ready()).get(row.type) : undefined;
}

/** The actions a container's type offers a turn, `never` ones left out. Empty for a container that does not exist. */
async function actionsFor(deps: OperationDeps, containerId: string) {
    const descriptor = await descriptorOf(deps, containerId);
    return (descriptor?.actions ?? []).filter(
        (action) => resolveRisk({ name: action.id, risk: action.risk }) !== "never"
    );
}

/** The capability `args` names, on the type of the container `args` names; nothing if either is not there. */
async function findCapability(deps: OperationDeps, args: Record<string, unknown>) {
    const name = String(args.capability ?? "");
    const descriptor = await descriptorOf(deps, typeof args.containerId === "string" ? args.containerId : "");
    const capability = descriptor?.capabilities.find((entry) => entry.name === name);
    return capability && descriptor ? { descriptor, capability } : undefined;
}

/** The action `args` names, on the type of the container `args` names; nothing if either is not there. */
async function findAction(deps: OperationDeps, args: Record<string, unknown>) {
    const id = String(args.action ?? "");
    const descriptor = await descriptorOf(deps, typeof args.containerId === "string" ? args.containerId : "");
    const action = descriptor?.actions.find((entry) => entry.id === id);
    return action && descriptor ? { descriptor, action } : undefined;
}

/** Titles for the approval sentence. A container that does not exist is named by nothing. */
async function titleOf(deps: OperationDeps, containerId: string): Promise<string> {
    // cosmetic: an unnamed container in the approval sentence; `run` meets and reports the real failure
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
 *
 * `declared` is what the manifest classified this call as, and a `read` spends nothing: the budget is
 * for calls that do something, and charging a local lookup for it would spend the allowance on
 * exactly the calls that are meant to be free.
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
        declared: Risk;
    }
): Promise<unknown> {
    await deps.acl.require(ctx.userId, call.containerId, call.permission ?? "edit");
    if (call.declared !== "read") {
        ctx.pulls.spend();
    }
    return deps.plugins.callBackend(call.pluginId, {
        containerId: call.containerId,
        containerType: call.containerType,
        userId: ctx.userId,
        action: call.action,
        permission: call.permission ?? "edit",
        payload: call.payload
    });
}

/**
 * A capability's arguments as the person approving it reads them: `presses: control: Add a choice;
 * control: mode, value: single`. A capability's description is fixed and says what it *can* do; what
 * this call will do is in its arguments, and a question that leaves them out asks for a blank cheque —
 * "presses controls in a form" without which ones. Bounded, because it is a sentence, not a dump.
 */
export function argumentsInWords(args: Record<string, unknown>): string {
    const word = (value: unknown, depth: number): string => {
        if (value === null || value === undefined) {
            return "";
        }
        if (typeof value !== "object") {
            return String(value);
        }
        if (Array.isArray(value)) {
            return value.map((entry) => word(entry, depth + 1)).join("; ");
        }
        return Object.entries(value as Record<string, unknown>)
            .map(([key, entry]) => `${key}: ${word(entry, depth + 1)}`)
            .join(depth === 0 ? " · " : ", ");
    };
    const said = word(args, 0);
    return said.length > 600 ? `${said.slice(0, 599)}…` : said;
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
