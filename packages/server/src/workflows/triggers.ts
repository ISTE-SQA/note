import type { WorkflowPort } from "@note/protocol";
import { portsFromSchema } from "@note/container-model";
import type { PluginRegistry } from "../plugins/registry.js";

/**
 * What can start a workflow (ADR 0037 item 5).
 *
 * Two sources, one shape. The **platform's** triggers are here, because they are about containers and
 * time and the platform is what knows about those; a **plugin's** are in its manifest, because only
 * mail knows a mail arrived. Both end up as a {@link TriggerDefinition}, so the node picker, the
 * subscription table and the matcher have one kind of thing to deal with.
 *
 * The matching rule is the same for both and it is deliberately weak: every configured filter must
 * hold, an unconfigured filter matches everything, and a filter this build does not understand
 * matches everything too. The failure mode is a workflow that runs when it did not need to, which is
 * a run in the history somebody can look at — as against a workflow that silently never runs, which
 * looks exactly like a workflow that is broken.
 */

export interface TriggerDefinition {
    id: string;
    label: string;
    description: string;
    icon: string;
    /** The plugin that declares it, or `note.core`. Shown in the picker's grouping. */
    source: string;
    /** Rendered as the trigger node's form. */
    configSchema?: Record<string, unknown>;
    /** One output port per top-level property. See `ports.ts`. */
    outputs: WorkflowPort[];
    /**
     * Whether this trigger is delivered by a plugin service posting to the delivery route, as opposed
     * to being raised inside the platform. Read by the route: a service may fire its own plugin's
     * triggers and nothing else, and a service claiming `container.changed` would be claiming to
     * speak for the platform.
     */
    external: boolean;
}

const container = (label: string): WorkflowPort => ({
    id: "container",
    label,
    type: "container",
    required: false
});

const text = (id: string, label: string): WorkflowPort => ({ id, label, type: "text", required: false });

/**
 * A configuration field that holds one container, picked in the form's container picker. Every
 * platform trigger's "This container", "Inside" and "Workflow" is one.
 */
function containerField(title: string, description: string): Record<string, unknown> {
    return { type: "string", title, description, "x-note-container": true };
}

/** The optional container a manual or scheduled run is about, as its configuration form asks for it. */
const runContainerField = containerField(
    "Container",
    "Handed to the graph as the container this run is about. Optional."
);

/**
 * The platform's own triggers.
 *
 * `manual` is first and is not a filter on anything: it is the Run button, and it exists as a *node*
 * rather than as a property of the workflow because a graph with two entry points — one on a
 * schedule, one by hand — is a normal thing, and the run history should say which door was used.
 */
export const platformTriggers: TriggerDefinition[] = [
    {
        id: "manual",
        label: "Run by hand",
        description: "Starts when somebody presses Run. Nothing else fires it.",
        icon: "play",
        source: "note.core",
        configSchema: {
            type: "object",
            properties: {
                container: runContainerField
            }
        },
        outputs: [container("Container"), text("time", "Started at")],
        external: false
    },
    {
        id: "schedule",
        label: "On a schedule",
        description: "Starts every hour, day or week — with no browser open.",
        icon: "clock",
        source: "note.core",
        configSchema: {
            type: "object",
            required: ["every"],
            properties: {
                every: {
                    type: "string",
                    title: "How often",
                    enum: ["hour", "day", "week"],
                    "x-note-enum-labels": { hour: "Every hour", day: "Every day", week: "Every week" },
                    default: "day"
                },
                at: {
                    type: "string",
                    title: "At",
                    description: "Time of day, 24-hour, e.g. 09:00. Ignored for hourly.",
                    default: "09:00"
                },
                weekday: {
                    type: "string",
                    title: "On",
                    enum: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"],
                    default: "mon",
                    "x-note-visible-when": { field: "every", equals: "week" }
                },
                container: runContainerField
            }
        },
        outputs: [container("Container"), text("time", "Fired at")],
        external: false
    },
    {
        id: "container.created",
        label: "Container created",
        description: "Starts when a container of a type, or inside a folder, comes into existence.",
        icon: "file-plus",
        source: "note.core",
        configSchema: {
            type: "object",
            properties: {
                type: {
                    type: "string",
                    title: "Of type",
                    description: "A container type, e.g. document. Any if blank."
                },
                parentId: containerField("Inside", "Only containers created under this one, at any depth.")
            }
        },
        outputs: [container("Container"), text("title", "Title"), text("type", "Type")],
        external: false
    },
    {
        id: "container.changed",
        label: "Container changed",
        description: "Starts when a container is edited, renamed, moved to another folder or restored.",
        icon: "file-pen",
        source: "note.core",
        configSchema: {
            type: "object",
            properties: {
                containerId: containerField(
                    "This container",
                    "One specific container. Leave blank to watch a type or a folder instead."
                ),
                type: { type: "string", title: "Of type", description: "A container type. Any if blank." },
                parentId: containerField("Inside", "Only containers under this one, at any depth."),
                change: {
                    type: "string",
                    title: "Kind of change",
                    enum: ["", "updated", "moved", "restored", "aclChanged"],
                    "x-note-enum-labels": {
                        "": "Any change",
                        updated: "Edited",
                        moved: "Moved",
                        restored: "Restored from the trash",
                        aclChanged: "Sharing changed"
                    }
                }
            }
        },
        outputs: [container("Container"), text("title", "Title"), text("type", "Type"), text("change", "Change")],
        external: false
    },
    {
        /**
         * A workflow started by another workflow — the composition the user asked for.
         *
         * It is a *trigger* rather than a "call workflow" operation on purpose. An operation would
         * make one graph block on another, which turns two independent things that can each park on a
         * person into one thing that parks twice; and it would put a workflow's authority inside
         * another workflow's, where reading the canvas would no longer tell you what may happen. As a
         * trigger, the second graph runs as its **own** owner with its own history, and the wire
         * between them is one line in the picker.
         */
        id: "workflow.finished",
        label: "Workflow finished",
        description: "Starts when another workflow's run ends. Chains one graph onto another.",
        icon: "workflow",
        source: "note.core",
        configSchema: {
            type: "object",
            properties: {
                workflowId: containerField("Workflow", "Which workflow's runs to watch. Any if blank."),
                state: {
                    type: "string",
                    title: "Ended",
                    enum: ["", "done", "error"],
                    "x-note-enum-labels": { "": "However it ended", done: "Successfully", error: "With an error" }
                }
            }
        },
        outputs: [
            { id: "container", label: "Workflow", type: "container", required: false },
            text("state", "State"),
            text("runId", "Run")
        ],
        external: false
    },
    {
        /**
         * The assistant stopped in a chat to ask the person something (ADR 0235).
         *
         * An event about the **chat**, not a container of its own: the question is a row on the
         * parked turn's rail, and the conversation is what a person opens to answer it. So `container`
         * is the chat, and a `notify` step wired to it with "Mark read when opened" is read the moment
         * that chat is in front, exactly as a RocketChat message is read in its room. Delivered to the
         * one person the question is put to, so in a shared chat nobody else's workflow hears it.
         */
        id: "agent.approvalRequested",
        label: "Assistant asks for approval",
        description: "Starts when the assistant stops in one of your chats to ask you before it acts.",
        icon: "shield-alert",
        source: "note.core",
        configSchema: {
            type: "object",
            properties: {
                containerId: containerField("In this chat", "One specific conversation. Any of yours if blank."),
                parentId: containerField("Inside", "Only chats under this folder, at any depth.")
            }
        },
        outputs: [
            container("Chat"),
            text("title", "Chat title"),
            text("question", "Question"),
            text("tool", "Operation"),
            text("risk", "Risk")
        ],
        external: false
    }
];

/** The fallback for a plugin trigger whose manifest declares no `payloadSchema`. */
const opaquePayload: WorkflowPort[] = [
    { id: "container", label: "Container", type: "container", required: false },
    { id: "payload", label: "Payload", type: "object", required: false }
];

/**
 * Everything that can start a workflow on this instance, right now.
 *
 * Assembled per call rather than cached, for the reason the operation registry is: installing a
 * plugin adds triggers, and a list built at boot would offer the ones that have been uninstalled.
 */
export async function allTriggers(plugins: PluginRegistry): Promise<TriggerDefinition[]> {
    const installed = await plugins.list();
    const fromPlugins = installed.flatMap((plugin) =>
        (plugin.manifest.triggers ?? []).map((trigger): TriggerDefinition => {
            const declared = portsFromSchema(trigger.payloadSchema, { required: false });
            return {
                id: trigger.id,
                label: trigger.name,
                description: `Fired by ${plugin.manifest.name}.`,
                icon: plugin.manifest.icon || "zap",
                source: plugin.manifest.id,
                ...(trigger.configSchema && { configSchema: trigger.configSchema }),
                outputs: declared.length > 0 ? declared : opaquePayload,
                external: true
            };
        })
    );
    return [...platformTriggers, ...fromPlugins];
}

/**
 * Whether a subscription configured with `config` wants an occurrence carrying `payload`.
 *
 * Every configured key must hold; a blank, absent or unrecognised one holds vacuously. Strings match
 * **case-insensitively by substring**, because every string filter in the product's manifests is
 * phrased that way — "Subject contains", "From contains" — and a filter that demanded the whole
 * subject would be a filter nobody could use.
 *
 * Two keys are the platform's and are not matched here: `parentId`, which is a question about the
 * containment tree that needs a database, and `container`, which is an input rather than a filter.
 * `subscriptions.ts` answers the first and ignores the second.
 *
 * **A property the trigger's `configSchema` declares as an `enum` is matched exactly** (ADR 0153),
 * and its `default` stands in for a node that was never given a value. A choice out of a list is not
 * a phrase to look for: `calendar.eventUpcoming` fires once per lead time, and "1h" found inside "12h"
 * — or a node left at its default matching every one of the nine — would be nine reminders for one
 * event.
 */
export function payloadMatches(
    config: Record<string, unknown>,
    payload: Record<string, unknown>,
    configSchema?: Record<string, unknown>
): boolean {
    const enums = enumProperties(configSchema);
    const effective: Record<string, unknown> = { ...config };
    for (const [key, property] of enums) {
        if (effective[key] === undefined && property.default !== undefined) {
            effective[key] = property.default;
        }
    }
    for (const [key, expected] of Object.entries(effective)) {
        if (key === "parentId" || key === "container") {
            continue;
        }
        if (expected === undefined || expected === null || expected === "") {
            continue;
        }
        const actual = payload[key];
        if (actual === undefined || actual === null) {
            return false;
        }
        if (typeof expected === "string") {
            const wanted = expected.toLowerCase();
            const found = String(actual).toLowerCase();
            if (enums.has(key) ? found !== wanted : !found.includes(wanted)) {
                return false;
            }
            continue;
        }
        if (expected !== actual) {
            return false;
        }
    }
    return true;
}

/** The top-level properties of a JSON Schema that carry an `enum`, by name. */
function enumProperties(schema: Record<string, unknown> | undefined): Map<string, Record<string, unknown>> {
    const properties = schema?.properties;
    const found = new Map<string, Record<string, unknown>>();
    if (properties === null || typeof properties !== "object" || Array.isArray(properties)) {
        return found;
    }
    for (const [key, property] of Object.entries(properties as Record<string, unknown>)) {
        if (property !== null && typeof property === "object" && Array.isArray((property as { enum?: unknown }).enum)) {
            found.set(key, property as Record<string, unknown>);
        }
    }
    return found;
}
