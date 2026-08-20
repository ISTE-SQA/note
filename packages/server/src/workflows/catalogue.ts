import { portsFromSchema, shapeOf, transformPresets } from "@note/container-model";
import type { WorkflowNode, WorkflowNodeTemplate } from "@note/protocol";
import { allTriggers } from "./triggers.js";
import type { Operation, OperationRegistry } from "../agent/operations/index.js";
import type { PluginRegistry } from "../plugins/registry.js";

/**
 * The node picker, assembled from what is installed (ADR 0037).
 *
 * Built per request rather than cached, for the reason the operation registry is built per turn:
 * installing a plugin adds triggers, capabilities and actions, and a catalogue built at boot would
 * offer what has been uninstalled and hide what has just arrived.
 *
 * It doubles as the **context** the shared node model reads — see `workflow-nodes.ts`. That is why
 * every template carries its full port lists rather than only a label: the same object that draws the
 * picker is the object the canvas and the runner ask "what does this node take".
 */

/**
 * Which section an operation belongs in.
 *
 * Platform operations are "Containers"; a plugin verb is grouped under the first dotted segment of
 * its name, which is what its author already chose — `calendar.*` is "Calendar", `mail.*` is "Mail".
 * The plugin's display name would be nicer and costs a lookup per operation; the prefix is carried by
 * the name itself and is right nearly always.
 */
function groupOf(operation: Operation): string {
    const dot = operation.name.indexOf(".");
    if (dot < 0) {
        return "Containers";
    }
    const prefix = operation.name.slice(0, dot);
    return prefix.charAt(0).toUpperCase() + prefix.slice(1);
}

/** An operation's description is written for a language model and runs to a paragraph. A row is a line. */
function firstSentence(description: string): string {
    return (description.split(/(?<=\.)\s/)[0] ?? "").slice(0, 300);
}

const node = (kind: WorkflowNode["kind"], config: Record<string, unknown> = {}): WorkflowNode => ({
    id: "",
    kind,
    x: 0,
    y: 0,
    config
});

/** The shape of a template's own node, resolved against a catalogue that already holds it. */
function shapeIn(
    templates: WorkflowNodeTemplate[],
    candidate: WorkflowNode
): Pick<WorkflowNodeTemplate, "inputs" | "outputs"> {
    const shape = shapeOf(candidate, { templates });
    return { inputs: shape.inputs, outputs: shape.outputs };
}

export async function buildCatalogue(
    plugins: PluginRegistry,
    registry: OperationRegistry
): Promise<WorkflowNodeTemplate[]> {
    const templates: WorkflowNodeTemplate[] = [];

    for (const trigger of await allTriggers(plugins)) {
        templates.push({
            id: `trigger:${trigger.id}`,
            kind: "trigger",
            label: trigger.label,
            description: trigger.description,
            icon: trigger.icon,
            group: "Triggers",
            config: { trigger: trigger.id },
            inputs: [],
            // A trigger's outputs come from its own declaration — the platform's list, or a plugin
            // manifest's `payloadSchema`. `shapeOf` reads them back off this, so this is the source.
            outputs: [...trigger.outputs, { id: "done", label: "Done", type: "control", required: false }],
            ...(trigger.configSchema && { configSchema: trigger.configSchema })
        });
    }

    /*
     * `never` operations are absent because `offered()` is what excludes them — the same filter the
     * agent's tool list goes through, not a second rule to keep in step with it (ADR 0035: they are
     * "not offered", which means no tool, no dialog, no picker row).
     */
    for (const operation of registry.offered()) {
        templates.push({
            id: `operate:${operation.name}`,
            kind: "operate",
            label: operation.name,
            description: firstSentence(operation.description),
            icon: "square-function",
            group: groupOf(operation),
            config: { operation: operation.name },
            inputs: [
                ...portsFromSchema(operation.args),
                { id: "after", label: "After", type: "control", required: false }
            ],
            outputs: [
                ...portsFromSchema(operation.result, { required: false }),
                { id: "done", label: "Done", type: "control", required: false }
            ],
            risk: operation.risk
        });
    }

    templates.push({
        id: "read",
        kind: "read",
        label: "Read a container",
        description: "Its text, as the platform projects it — the same text search and the assistant read.",
        icon: "book-open",
        group: "Steps",
        config: {},
        ...shapeIn(templates, node("read")),
        risk: "read"
    });

    const analyzeConfig = {
        prompt: "",
        model: "",
        schema: { type: "object", properties: { summary: { type: "string", description: "" } } }
    };
    templates.push({
        id: "analyze",
        kind: "analyze",
        label: "Ask a model",
        description:
            "Reads text and fills a shape you describe. It calls no tools and changes nothing — wire its " +
            "answer into a step that does.",
        icon: "sparkles",
        group: "Steps",
        config: analyzeConfig,
        ...shapeIn(templates, node("analyze", analyzeConfig))
    });

    templates.push({
        id: "notify",
        kind: "notify",
        label: "Notify",
        description: "Puts a line in the owner's notification centre.",
        icon: "bell",
        group: "Steps",
        config: {},
        ...shapeIn(templates, node("notify")),
        risk: "write"
    });

    templates.push({
        id: "branch",
        kind: "branch",
        label: "Branch",
        description: "Sends what it is given one way or the other, depending on a condition.",
        icon: "git-branch",
        group: "Logic",
        config: { condition: "value" },
        ...shapeIn(templates, node("branch", { condition: "value" }))
    });

    templates.push({
        id: "ask",
        kind: "ask",
        label: "Ask a person",
        description: "Stops and puts a question to the owner. The run waits — for an hour if it has to.",
        icon: "circle-help",
        group: "Logic",
        config: { question: "" },
        ...shapeIn(templates, node("ask", { question: "" })),
        risk: "confirm"
    });

    for (const preset of transformPresets) {
        const config = { preset: preset.id, expression: preset.expression, inputs: preset.inputs };
        templates.push({
            id: `transform:${preset.id}`,
            kind: "transform",
            label: preset.label,
            description: preset.description,
            icon: preset.icon,
            group: preset.group,
            config,
            ...shapeIn(templates, node("transform", config))
        });
    }

    return templates;
}
