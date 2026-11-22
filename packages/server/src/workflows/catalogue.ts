import {
    branchPresets,
    portsFromSchema,
    shapeOf,
    transformPresets,
    type BranchPreset,
    type TransformPreset
} from "@note/container-model";
import type { WorkflowContainerType, WorkflowNode, WorkflowNodeTemplate } from "@note/protocol";
import { allTriggers } from "./triggers.js";
import type { Operation, OperationRegistry } from "../agent/operations/index.js";
import type { ContainerTypeRegistry } from "../containers/registry.js";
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

/**
 * What the picker calls an operation.
 *
 * An operation's `name` is written for a language model: `search_containers`, `list_children`,
 * `invoke_capability`. That is the right thing to hand a provider as a tool name and the wrong thing
 * to put in a menu — the picker's largest section was fifteen rows of snake_case identifiers, in a
 * list whose entire purpose is to be scanned by eye, next to sections reading "Run by hand" and "Ask
 * a model". It read as debug output that had been left in.
 *
 * A declared {@link Operation.label} wins. Failing that the name is turned into a sentence, which is a
 * genuine improvement rather than a placeholder — `mail.send` becomes "Send", `create_container`
 * becomes "Create container" — and, being a derivation, it cannot be the thing somebody forgets when
 * they add the next operation.
 *
 * The name itself is not lost: it is the node's own detail line on the canvas, and the preview card
 * in the picker shows it under the ports. Which operation a node calls is a fact somebody debugging a
 * workflow needs exactly, so it stays exact — where a reader has asked for it.
 */
function labelOf(operation: Operation): string {
    if (operation.label) {
        return operation.label;
    }
    const bare = operation.name.slice(operation.name.indexOf(".") + 1);
    const words = bare
        .replace(/[._]+/g, " ")
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .trim();
    return words.charAt(0).toUpperCase() + words.slice(1);
}

/** A bare node of one kind, placed nowhere, for asking `shapeOf` what that kind's ports are. */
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

/**
 * Every template the picker offers, in its order: triggers, operations, the steps, then logic.
 *
 * Built into one array in that order because the later templates are shaped *against* it — `shapeIn`
 * resolves a node's ports with the catalogue so far as its context.
 */
export async function buildCatalogue(
    plugins: PluginRegistry,
    registry: OperationRegistry
): Promise<WorkflowNodeTemplate[]> {
    const templates: WorkflowNodeTemplate[] = [];
    pushTriggerTemplates(templates, await allTriggers(plugins));
    pushOperationTemplates(templates, registry);
    pushStepTemplates(templates);
    pushLogicTemplates(templates);
    return templates;
}

/** One template per trigger, platform and plugin alike, with the outputs its declaration names. */
function pushTriggerTemplates(
    templates: WorkflowNodeTemplate[],
    triggers: Awaited<ReturnType<typeof allTriggers>>
): void {
    for (const trigger of triggers) {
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
}

/** One template per offered operation, its ports read off the operation's argument and result schemas. */
function pushOperationTemplates(templates: WorkflowNodeTemplate[], registry: OperationRegistry): void {
    /*
     * `never` operations are absent because `offered()` is what excludes them — the same filter the
     * agent's tool list goes through, not a second rule to keep in step with it (ADR 0035: they are
     * "not offered", which means no tool, no dialog, no picker row).
     */
    for (const operation of registry.offered()) {
        templates.push({
            id: `operate:${operation.name}`,
            kind: "operate",
            label: labelOf(operation),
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
}

/** What the picker says the `analyze` step does. */
const analyzeDescription =
    "Reads text and fills a shape you describe: `schema` is a JSON Schema, and every property " +
    "in it becomes an output port to wire from — so asking for a field in the prompt and not " +
    "in the schema gets you neither. It calls no tools and changes nothing.";

/** What the picker says the `agent` step does. */
const agentDescription =
    "Give it a task and it works out the steps, calling the same operations the assistant has — " +
    "within the authority you set here. Use it where you cannot draw the steps in advance.";

/** What the picker says the `notify` step does. */
const notifyDescription =
    "Puts a line in the owner's notification centre. The icon and its colour are yours to " +
    "choose — set them here, or wire them in so a step further up decides how much this one " +
    "matters.";

/** The built-in steps: read a container, ask a model, an agent, and notify. */
function pushStepTemplates(templates: WorkflowNodeTemplate[]): void {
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
        description: analyzeDescription,
        icon: "sparkles",
        group: "Steps",
        config: analyzeConfig,
        ...shapeIn(templates, node("analyze", analyzeConfig))
    });

    /**
     * The agent step (ADR 0037).
     *
     * Its config is the whole of what a person configures — the task, the model, and the two halves of
     * the authority — and it is *not* a `configSchema`, because `reach` decides whether the node has a
     * container port at all. A generated form cannot express "this field changes the node's shape";
     * `NodeProperties.vue` draws this one by hand, as it does for `analyze`.
     *
     * `risk` is absent here on purpose. Every other template's risk is a constant of the operation it
     * names, and this node's is a constant of *its own configuration* — `shapeOf` derives it from
     * `authority`, so a card that says "changes things" is saying what that node was set to, not what
     * the kind is capable of. A `risk` in the template would be a second, wrong answer.
     */
    templates.push({
        id: "agent",
        kind: "agent",
        label: "Agent",
        description: agentDescription,
        icon: "bot",
        group: "Steps",
        config: { task: "", model: "", authority: "read", reach: "everything" },
        ...shapeIn(templates, node("agent", { authority: "read", reach: "everything" }))
    });

    templates.push({
        id: "notify",
        kind: "notify",
        label: "Notify",
        description: notifyDescription,
        icon: "bell",
        group: "Steps",
        config: {},
        ...shapeIn(templates, node("notify")),
        risk: "write"
    });
}

/** Branching (plain and presets), asking a person, and the transform presets. */
function pushLogicTemplates(templates: WorkflowNodeTemplate[]): void {
    templates.push({
        id: "branch",
        kind: "branch",
        label: "Branch",
        description:
            "Sends what it is given one way or the other, depending on a condition — an expression over " +
            'this step\'s own inputs, like `value == "now"`. A condition that does not read an input ' +
            "decides the same way every time.",
        icon: "git-branch",
        group: "Logic",
        config: { condition: "value" },
        ...shapeIn(templates, node("branch", { condition: "value" }))
    });

    for (const preset of branchPresets) {
        pushPreset(templates, "branch", preset, { preset: preset.id, condition: preset.condition });
    }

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
        pushPreset(templates, "transform", preset, {
            preset: preset.id,
            expression: preset.expression,
            inputs: preset.inputs
        });
    }
}

/** One preset's template: a `kind` node with the preset's own wording and `config`, shaped against the catalogue so far. */
function pushPreset(
    templates: WorkflowNodeTemplate[],
    kind: "branch" | "transform",
    preset: BranchPreset | TransformPreset,
    config: Record<string, unknown>
): void {
    templates.push({
        id: `${kind}:${preset.id}`,
        kind,
        label: preset.label,
        description: preset.description,
        icon: preset.icon,
        group: preset.group,
        config,
        ...shapeIn(templates, node(kind, config))
    });
}

/**
 * The container types, as a canvas needs them (ADR 0037).
 *
 * **Not filtered to the offered ones**, which it was until the canvas had to answer a question about
 * a type nobody may create. A container node can name a container of *any* type — a conversation, a
 * mail account, a section of a page — so the placement rule has to be answerable about types that are
 * never in a "New…" menu. `offered` rides along instead, and the guided create form applies it.
 *
 * `createSchema` is the type's own `agentSchema.create`, which is what `fields.ts` filters the values
 * against when the step runs: the form asks for exactly what will be accepted.
 */
export async function buildContainerTypes(types: ContainerTypeRegistry): Promise<WorkflowContainerType[]> {
    const known = await types.knownTypes();
    return known
        .map((descriptor) => ({
            type: descriptor.type,
            label: descriptor.label,
            offered: descriptor.offered,
            creatableIn: descriptor.creatableIn,
            contains: descriptor.contains,
            ...(descriptor.icon && { icon: descriptor.icon }),
            ...(descriptor.agentSchema?.create && { createSchema: descriptor.agentSchema.create })
        }))
        .sort((left, right) => left.label.localeCompare(right.label));
}
