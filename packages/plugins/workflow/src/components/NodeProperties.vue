<script setup lang="ts">
import { branchPresets, checkExpression, functionDocs, shapeOf, type NodeContext } from "@note/container-model";
import { Button } from "@note/ui/button";
import { Input } from "@note/ui/input";
import { Label } from "@note/ui/label";
import { ScrollArea } from "@note/ui/scroll-area";
import { Switch } from "@note/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@note/ui/select";
import { Textarea } from "@note/ui/textarea";
import { cn } from "@note/ui/lib/utils";
import { labelColors, type LabelColor } from "@note/protocol";
import type {
    AgentModel,
    WorkflowContainerType,
    WorkflowNode,
    WorkflowNodeTemplate,
    WorkflowPort
} from "@note/protocol";
import { Ban, Trash2 } from "@lucide/vue";
import { computed, ref, watch, type Component } from "vue";
import { SchemaFields, type ContainerPicking } from "@note/ui/schema-form";

/**
 * The selected node's configuration (Note.md §8.2, ADR 0037).
 *
 * Three kinds of field, and which a node gets depends on what it is:
 *
 *  - **The trigger's own filters** come from its `configSchema` — the platform's for a platform
 *    trigger, the plugin manifest's for a plugin one — and are drawn by the shared schema form. So a
 *    plugin that adds a trigger gets a properties panel with no client change at all.
 *  - **Bindings** are the answer to "what goes into this input when no wire does". Every input port
 *    gets one, which is what makes a folder pickable in the panel rather than only wireable from
 *    somewhere. A port that *is* wired shows what it is wired from and takes no binding, because two
 *    answers to one question is a graph that reads one way and runs another.
 *  - **The kind's own fields**: the prompt and answer shape for `analyze`, the expression for
 *    `transform`, the condition for `branch`, the question for `ask`.
 *
 * Every change is written straight through to the CRDT — there is no save button anywhere in a
 * workflow, for the same reason there is none in a document.
 */

const props = defineProps<{
    node: WorkflowNode;
    templates: readonly WorkflowNodeTemplate[];
    models: readonly AgentModel[];
    /** What a `create_container` step may make, and what each takes. See {@link creating}. */
    containerTypes: readonly WorkflowContainerType[];
    /** Which of this node's inputs already have a wire, so the panel offers no binding for them. */
    wiredInputs: Set<string>;
    problems: string[];
    /** How a container-valued field reaches the tree: the shell's picker, through `ctx`. */
    picking: ContainerPicking;
    /** `ctx.ui.icon`: a glyph named here is resolved by the shell, which owns the icon set. */
    icon: (name: string) => Component;
    /** `ctx.ui.pickIcon`: the shell's grid. `undefined` back means cancelled, `null` means cleared. */
    pickIcon: (options?: { icon?: string | null; subject?: string }) => Promise<string | null | undefined>;
}>();

const emit = defineEmits<{
    configure: [config: Record<string, unknown>];
    rename: [label: string | undefined];
    remove: [];
    /** Open the container this node names, in a tab. */
    open: [containerId: string];
}>();

const context = computed<NodeContext>(() => ({ templates: props.templates }));
const shape = computed(() => shapeOf(props.node, context.value));
const template = computed(() =>
    props.templates.find((entry) =>
        props.node.kind === "operate"
            ? entry.id === `operate:${String(props.node.config.operation ?? "")}`
            : props.node.kind === "trigger"
              ? entry.id === `trigger:${String(props.node.config.trigger ?? "")}`
              : entry.kind === props.node.kind
    )
);

const bindings = computed<Record<string, unknown>>(() => {
    const value = props.node.config.bindings;
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
});

/**
 * Inputs a person may answer here: everything that is not control, not already wired, and **not a
 * container**.
 *
 * Minus the two the guided create form above owns. Offering `type` as a free-text box *and* as a list
 * of the installed types is offering two answers to one question, and the box is the wrong one — it
 * takes `calendar-evemt` without complaint and the step fails at run time.
 *
 * Minus containers, since ADR 0056. A container reached this panel as a modal picker: a button
 * reading "Choose…" that opened the tree over the canvas, and afterwards a box with a title in it.
 * Nothing on the canvas said which folder a step wrote to — you had to select the box and read the
 * side panel, one step at a time — and the same fact was expressed two ways depending on where it
 * came from, a wire or a box, which the planner then had to keep asking about (`configuredInstead`).
 * Now there is one way: the container is a node, and a node can be looked at.
 */
const guided = new Set(["type", "fields"]);

/**
 * The notify step's own two, drawn as a grid of glyphs and a row of swatches instead (see the
 * template). They are ports so that they can be *wired* — a branch deciding how much a run's outcome
 * matters is the whole reason a notification has a colour — but a text box asking somebody to spell
 * `circle-alert` from memory is not a way to choose an icon, and a text box asking for a colour is a
 * way to type `purple` and get nothing.
 */
const notifyAppearance = new Set(["icon", "color"]);

const bindable = computed(() =>
    shape.value.inputs.filter(
        (port) =>
            port.type !== "control" &&
            port.type !== "container" &&
            !props.wiredInputs.has(port.id) &&
            !(creating.value && guided.has(port.id)) &&
            !(props.node.kind === "notify" && notifyAppearance.has(port.id))
    )
);

/**
 * Container ports, and where their value is to come from.
 *
 * Every one of them is listed — wired or not — because "what folder does this write to" is the
 * question this section answers, and a port that *is* wired answers it by naming the box on the other
 * end of the wire. The unwired ones say what to do instead, which is drag one in.
 */
const containerPorts = computed(() => shape.value.inputs.filter((port) => port.type === "container"));

/**
 * Whether a required input already has an answer — a wire, or a value in the node's configuration.
 *
 * Only the colour of the star depends on it: a requirement that has been met is not a complaint, and
 * red is the colour this canvas uses for what is wrong.
 */
function answered(port: WorkflowPort): boolean {
    return props.wiredInputs.has(port.id) || bindings.value[port.id] !== undefined;
}

/** The container this node *is*, when it is one. */
const named = computed(() => (props.node.kind === "container" ? String(props.node.config.container ?? "") : ""));

const namedType = computed(() =>
    props.containerTypes.find((entry) => entry.type === String(props.node.config.containerType ?? ""))
);

function change(patch: Record<string, unknown>): void {
    emit("configure", { ...props.node.config, ...patch });
}

function bind(portId: string, value: unknown): void {
    const next = { ...bindings.value };
    if (value === undefined || value === "" || value === null) {
        delete next[portId];
    } else {
        next[portId] = value;
    }
    change({ bindings: next });
}

// --- the kind-specific fields ------------------------------------------------------------------

const label = ref(props.node.label ?? "");
watch(
    () => props.node.id,
    () => (label.value = props.node.label ?? "")
);
watch(
    () => props.node.label,
    (value) => (label.value = value ?? "")
);

const expression = computed({
    get: () => String(props.node.config.expression ?? ""),
    set: (value: string) => change({ expression: value })
});
const condition = computed({
    get: () => String(props.node.config.condition ?? ""),
    set: (value: string) => change({ condition: value })
});
/** The menu a preset branch draws over its condition — "Filter by priority" — or undefined for a plain one. */
const branchPreset = computed(() =>
    props.node.kind === "branch" ? branchPresets.find((preset) => preset.id === props.node.config.preset) : undefined
);
/** Which menu choice the condition currently is, or empty when somebody has edited it by hand. */
const branchChoice = computed({
    get: () => branchPreset.value?.choices.find((choice) => choice.condition === condition.value)?.id ?? "",
    set: (id: string) => {
        const choice = branchPreset.value?.choices.find((candidate) => candidate.id === id);
        if (choice) {
            condition.value = choice.condition;
        }
    }
});
const expressionProblem = computed(() =>
    props.node.kind === "transform"
        ? checkExpression(expression.value)
        : props.node.kind === "branch"
          ? checkExpression(condition.value)
          : undefined
);

/** The transform's input names, edited as a comma-separated list because that is what they are. */
const inputNames = computed({
    get: () => (Array.isArray(props.node.config.inputs) ? (props.node.config.inputs as string[]).join(", ") : ""),
    set: (value: string) =>
        change({
            inputs: value
                .split(",")
                .map((name) => name.trim())
                .filter((name) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name))
        })
});

/**
 * `analyze`'s output shape, edited as the JSON Schema it is.
 *
 * A field-by-field builder was the alternative and is the wrong first version: the shape is the one
 * thing on this canvas that a person is genuinely *designing*, nested objects and enums included, and
 * a builder that supported half of JSON Schema would be a builder people had to work around. The text
 * is parsed on every keystroke and the ports follow it, so the feedback is immediate either way.
 */
const schemaText = ref(JSON.stringify(props.node.config.schema ?? {}, null, 2));
const schemaProblem = ref<string>();
/**
 * The schema as somebody else wrote it — the agent, another tab. The node's id never changes under
 * this component (the panel is keyed by it), so this is the one way the text can go stale, and the
 * next keystroke used to write the stale text back over the change. Left alone while the text here
 * does not parse, which is somebody halfway through typing, and when it already means what arrived,
 * which is the echo of our own commit and keeps their formatting.
 */
watch(
    () => props.node.config.schema,
    (schema) => {
        let current: unknown;
        try {
            current = JSON.parse(schemaText.value);
        } catch {
            return;
        }
        if (JSON.stringify(current) !== JSON.stringify(schema ?? {})) {
            schemaText.value = JSON.stringify(schema ?? {}, null, 2);
            schemaProblem.value = undefined;
        }
    },
    { deep: true }
);
function commitSchema(value: string): void {
    schemaText.value = value;
    try {
        const parsed: unknown = JSON.parse(value);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
            schemaProblem.value = "The answer's shape has to be an object.";
            return;
        }
        schemaProblem.value = undefined;
        change({ schema: parsed });
    } catch {
        schemaProblem.value = "That is not valid JSON yet.";
    }
}

/** See the comment on the model select. */
const defaultModel = "__instance_default__";

function pickModel(value: unknown): void {
    const chosen = String(value ?? "");
    change({ model: chosen === defaultModel ? "" : chosen });
}

/**
 * The `create_container` step, guided (ADR 0055).
 *
 * `create_container` is one operation with a `type` and a free-form `fields` object, and for the
 * **agent** that is exactly right — the type list is appended to its description, and `fields.ts`
 * filters what comes back against the type's own `agentSchema`. For a **person** drawing a graph it
 * was two text boxes: you had to know the type is spelled `calendar-event` and that it wants `start`
 * and `end` rather than `from` and `to`, and the only way to find out was to run the workflow and
 * read the error.
 *
 * The declaration was there the whole time. This renders the type as a list and its `createSchema`
 * with the shell's generated form — the same one the sidebar uses to make one of these by hand — so
 * the two ways of creating a calendar event ask for the same fields in the same words, because they
 * are reading the same schema. What the form cannot offer, the step cannot send; what it offers is
 * exactly what the filter will accept.
 */
const creating = computed(() => props.node.kind === "operate" && props.node.config.operation === "create_container");

/**
 * The types this form may offer, which is not every type the catalogue ships.
 *
 * The list carries all of them since ADR 0056, because the planner has to answer "may this live in
 * that" about types nobody creates by hand — a mirrored message, a section of a page. `offered` is
 * the registry's own answer to the different question this form asks, and it is the same filter the
 * sidebar's "New…" menu applies.
 */
const creatable = computed(() => props.containerTypes.filter((entry) => entry.offered));

const chosenType = computed(() =>
    props.containerTypes.find((entry) => entry.type === String(bindings.value.type ?? ""))
);

/**
 * The chosen type's create schema, **without `title`**.
 *
 * `create_container` takes a top-level `title` — required, and asked for as an ordinary binding below
 * — and the type's own schema declares one too, because `title` is one of the three names the platform
 * reserves in every `agentSchema` (`fields.ts`). Rendering both puts two title boxes in one panel, and
 * the operation resolves them as `{ ...fields, title: args.title }`: the top-level one wins, so the box
 * inside the type's section would be the one that silently did nothing.
 *
 * Everything else stays, `content` included — markdown for a document's body is exactly the kind of
 * thing this form exists to make askable.
 */
const createSchema = computed(() => {
    const schema = chosenType.value?.createSchema;
    if (!schema) {
        return undefined;
    }
    const properties = { ...((schema.properties as Record<string, unknown> | undefined) ?? {}) };
    delete properties.title;
    if (Object.keys(properties).length === 0) {
        return undefined;
    }
    const required = Array.isArray(schema.required)
        ? (schema.required as unknown[]).filter((name) => name !== "title")
        : undefined;
    return { ...schema, properties, ...(required && { required }) };
});

/** The fields bound for the chosen type, as the generated form wants them. */
const createFields = computed<Record<string, unknown>>(() => {
    const value = bindings.value.fields;
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
});

/**
 * Choosing a type clears the fields that belonged to the last one.
 *
 * Not tidiness: `fields` is filtered against the *chosen* type's schema when the step runs, so a
 * `start` left over from a calendar event would be silently dropped on the way into a document — and
 * "silently dropped" is the failure this whole panel exists to stop somebody walking into.
 */
function pickType(value: unknown): void {
    // Spread and omit rather than `delete`: `bindings` is typed as the record it is, and narrowing it
    // to the two keys this function touches would lose every other binding on the node.
    const { fields: _dropped, ...rest } = bindings.value as Record<string, unknown> & { fields?: unknown };
    void _dropped;
    change({ bindings: { ...rest, type: String(value ?? "") } });
}

// --- the notify step's glyph and its colour ------------------------------------------------------

/**
 * What the notification will look like, as it is currently configured.
 *
 * Read from `bindings` and not from `config`, because these are input *ports*: a value set in this
 * panel is a binding, exactly as a title typed here is, and the runner prefers a wire over either
 * (`resolveInputs`). That also means the two controls stand aside when something is wired in, the
 * same way the create form's type list does — see the template.
 */
const notifyIcon = computed(() => {
    const value = bindings.value.icon;
    return typeof value === "string" && value.length > 0 ? value : null;
});

/** The default the shell draws when nothing is chosen, shown here so the panel is not lying. */
const notifyIconName = computed(() => notifyIcon.value ?? "workflow");

const notifyColor = computed<LabelColor | null>(() => {
    const value = bindings.value.color;
    return typeof value === "string" && (labelColors as readonly string[]).includes(value)
        ? (value as LabelColor)
        : null;
});

async function chooseIcon(): Promise<void> {
    const chosen = await props.pickIcon({ icon: notifyIcon.value, subject: "this notification" });
    // `undefined` is a cancel and must change nothing; `null` is the grid's "no icon" tile, which
    // here means "back to the default" — there is no way to have a notification with no glyph at all.
    if (chosen !== undefined) {
        bind("icon", chosen);
    }
}

/** The two halves of an agent node's authority (ADR 0055). Both are drawn on the card. */
const authority = computed(() => (props.node.config.authority === "write" ? "write" : "read"));
const reach = computed(() => (props.node.config.reach === "container" ? "container" : "everything"));
</script>

<template>
    <ScrollArea class="h-full min-h-0">
        <div class="flex flex-col gap-4 p-3">
            <header class="flex items-start gap-2">
                <div class="min-w-0 flex-1">
                    <Label class="text-xs" for="workflow-node-label">Name</Label>
                    <Input
                        id="workflow-node-label"
                        v-model="label"
                        class="mt-1 h-8 text-sm"
                        :placeholder="template?.label ?? node.kind"
                        data-testid="workflow-node-label"
                        @change="emit('rename', label.trim() === '' ? undefined : label.trim())"
                    />
                </div>
                <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    class="mt-5"
                    aria-label="Delete this step"
                    data-testid="workflow-node-delete"
                    @click="emit('remove')"
                >
                    <Trash2 class="size-4" />
                </Button>
            </header>

            <p v-for="problem in problems" :key="problem" class="text-destructive text-xs">{{ problem }}</p>

            <!--
                A container node (ADR 0056). There is nothing to configure: it is the container that
                was dropped, and pointing it somewhere else means dropping a different one. What the
                panel is for here is saying *which* container, exactly, and getting you to it.
            -->
            <section v-if="node.kind === 'container'" class="flex flex-col gap-2">
                <h3 class="text-muted-foreground text-[11px] font-medium tracking-wide uppercase">The container</h3>
                <p class="text-muted-foreground text-xs">
                    {{ namedType?.label ?? String(node.config.containerType ?? "") }}, dragged in from the tree. Wire it
                    into any step that takes a container. To point at a different one, drag that one in instead.
                </p>
                <Button
                    v-if="named"
                    type="button"
                    size="sm"
                    variant="outline"
                    class="self-start"
                    data-testid="workflow-container-open"
                    @click="emit('open', named)"
                >
                    Open it
                </Button>
            </section>

            <!-- A trigger's filters, straight from whoever declared it. -->
            <section v-if="node.kind === 'trigger' && template?.configSchema" class="flex flex-col gap-2">
                <h3 class="text-muted-foreground text-[11px] font-medium tracking-wide uppercase">When</h3>
                <SchemaFields
                    :picking="picking"
                    :id-prefix="`workflow-trigger-${node.id}`"
                    :schema="template.configSchema"
                    :values="(node.config.config as Record<string, unknown>) ?? {}"
                    @change="change({ config: $event })"
                />
            </section>

            <section v-if="node.kind === 'analyze'" class="flex flex-col gap-2">
                <h3 class="text-muted-foreground text-[11px] font-medium tracking-wide uppercase">The model</h3>

                <Label class="text-xs" for="workflow-analyze-prompt">What to do with the text</Label>
                <Textarea
                    id="workflow-analyze-prompt"
                    rows="4"
                    data-testid="workflow-analyze-prompt"
                    :model-value="String(node.config.prompt ?? '')"
                    placeholder="Summarise this mail in one line."
                    @update:model-value="change({ prompt: String($event ?? '') })"
                />

                <Label class="text-xs" for="workflow-analyze-model">Model</Label>
                <!--
                    `defaultModel` is a sentinel, not a model id. The select refuses an item whose
                    value is the empty string — an empty value is how it clears itself — and "whatever
                    the instance is configured with" has to be a *choice* rather than the absence of
                    one, so it needs a value of its own. Stored as an empty string either way.
                -->
                <Select :model-value="node.config.model || defaultModel" @update:model-value="pickModel($event)">
                    <SelectTrigger id="workflow-analyze-model" class="w-full">
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        <SelectItem :value="defaultModel">The instance default</SelectItem>
                        <SelectItem v-for="model in models" :key="model.id" :value="model.id">
                            {{ model.label }}
                        </SelectItem>
                    </SelectContent>
                </Select>

                <Label class="text-xs" for="workflow-analyze-schema">The answer's shape</Label>
                <p class="text-muted-foreground text-xs">
                    A JSON Schema. Each property becomes an output you can wire from, and the model is made to fill it.
                </p>
                <Textarea
                    id="workflow-analyze-schema"
                    rows="8"
                    class="font-mono text-xs"
                    data-testid="workflow-analyze-schema"
                    :model-value="schemaText"
                    @update:model-value="commitSchema(String($event ?? ''))"
                />
                <p v-if="schemaProblem" class="text-destructive text-xs">{{ schemaProblem }}</p>
                <p class="text-muted-foreground text-xs" data-testid="workflow-model-failure-hint">
                    A model that is slow to load or busy is asked up to three times. If it still fails, “Failed” fires
                    with what went wrong — wire it to a step to hear about it, instead of the run ending there.
                </p>
            </section>

            <!-- The agent step: a task, and the authority it may do it with (ADR 0055). -->
            <section v-if="node.kind === 'agent'" class="flex flex-col gap-2">
                <h3 class="text-muted-foreground text-[11px] font-medium tracking-wide uppercase">The task</h3>
                <Textarea
                    id="workflow-agent-task"
                    rows="4"
                    data-testid="workflow-agent-task"
                    :model-value="String(node.config.task ?? '')"
                    placeholder="File this message under the right project, and say which."
                    @update:model-value="change({ task: String($event ?? '') })"
                />
                <p class="text-muted-foreground text-xs">
                    It works out the steps itself, calling the same operations the assistant has. Wire something into
                    “Material” to give it the text to work on.
                </p>
                <p class="text-muted-foreground text-xs">
                    If the model fails before the agent has changed anything, it is asked up to three times. A failure
                    it cannot get past fires “Failed” — wire it to a step to hear about it.
                </p>

                <Label class="text-xs" for="workflow-agent-model">Model</Label>
                <Select :model-value="node.config.model || defaultModel" @update:model-value="pickModel($event)">
                    <SelectTrigger id="workflow-agent-model" class="w-full">
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        <SelectItem :value="defaultModel">The instance default</SelectItem>
                        <SelectItem v-for="model in models" :key="model.id" :value="model.id">
                            {{ model.label }}
                        </SelectItem>
                    </SelectContent>
                </Select>

                <h3 class="text-muted-foreground mt-2 text-[11px] font-medium tracking-wide uppercase">
                    What it may do
                </h3>
                <!--
                    Two selects rather than one list of four, because they are two questions and a
                    person changes them independently: "may it write" and "where". Four combined rows
                    would read as four modes to learn instead of two switches to set.
                -->
                <Label class="text-xs" for="workflow-agent-authority">Authority</Label>
                <Select :model-value="authority" @update:model-value="change({ authority: String($event ?? 'read') })">
                    <SelectTrigger id="workflow-agent-authority" class="w-full" data-testid="workflow-agent-authority">
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        <SelectItem value="read">Read only</SelectItem>
                        <SelectItem value="write">Read, and make changes that need no approval</SelectItem>
                    </SelectContent>
                </Select>

                <Label class="text-xs" for="workflow-agent-reach">Reach</Label>
                <Select :model-value="reach" @update:model-value="change({ reach: String($event ?? 'everything') })">
                    <SelectTrigger id="workflow-agent-reach" class="w-full" data-testid="workflow-agent-reach">
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        <SelectItem value="everything">Everywhere you can</SelectItem>
                        <SelectItem value="container">Inside one container</SelectItem>
                    </SelectContent>
                </Select>

                <p class="text-muted-foreground text-xs">
                    <template v-if="reach === 'container'">
                        Drag the container onto the canvas and wire it into “Inside”. Anything outside it is refused,
                        and steps that range over everything — searching, remembering — are not offered at all.
                    </template>
                    <template v-else-if="authority === 'write'">
                        Anything that would need you to approve it is refused rather than held: nobody is watching a
                        workflow run.
                    </template>
                    <template v-else>Nothing it can call changes anything.</template>
                </p>
            </section>

            <!-- Making a container: the type as a list, and that type's own fields as a form. -->
            <section v-if="creating" class="flex flex-col gap-2">
                <h3 class="text-muted-foreground text-[11px] font-medium tracking-wide uppercase">What to make</h3>
                <!--
                    A wired `type` wins, so the list must not be offered beside it.

                    `type` is an ordinary text input and something may well be feeding it — a trigger
                    saying what kind of container just appeared, a branch choosing between two — and
                    the runner prefers the wire over anything configured here (`resolveInputs`). A
                    list that still let somebody pick would be the picker that silently did nothing,
                    which is the failure the guided form was built to remove.
                -->
                <template v-if="wiredInputs.has('type')">
                    <p class="text-muted-foreground text-xs">
                        The type is wired in from the canvas, so it is decided while the workflow runs. The fields below
                        cannot be offered for a type that is not known yet — wire
                        <span class="text-foreground">Fields</span> as well, or unwire the type to choose one here.
                    </p>
                </template>
                <template v-else>
                    <Label class="text-xs" for="workflow-create-type">Type</Label>
                    <Select :model-value="String(bindings.type ?? '')" @update:model-value="pickType($event)">
                        <SelectTrigger id="workflow-create-type" class="w-full" data-testid="workflow-create-type">
                            <SelectValue placeholder="Choose a type" />
                        </SelectTrigger>
                        <SelectContent>
                            <SelectItem v-for="entry in creatable" :key="entry.type" :value="entry.type">
                                {{ entry.label }}
                            </SelectItem>
                        </SelectContent>
                    </Select>

                    <!--
                        Wired `fields` wins over anything typed here, exactly as a wired `type` does,
                        so the form stands aside for the same reason the type list does.
                    -->
                    <p v-if="wiredInputs.has('fields')" class="text-muted-foreground text-xs">
                        The fields are wired in from the canvas.
                    </p>
                    <template v-else-if="createSchema">
                        <SchemaFields
                            :picking="picking"
                            :id-prefix="`workflow-create-${node.id}`"
                            :schema="createSchema"
                            :values="createFields"
                            @change="change({ bindings: { ...bindings, fields: $event } })"
                        />
                    </template>
                    <p v-else-if="chosenType" class="text-muted-foreground text-xs">
                        A {{ chosenType.label.toLowerCase() }} takes nothing but a title.
                    </p>
                </template>
            </section>

            <section v-if="node.kind === 'transform'" class="flex flex-col gap-2">
                <h3 class="text-muted-foreground text-[11px] font-medium tracking-wide uppercase">Expression</h3>
                <Label class="text-xs" for="workflow-transform-inputs">Inputs</Label>
                <Input
                    id="workflow-transform-inputs"
                    v-model="inputNames"
                    class="h-8 font-mono text-xs"
                    placeholder="a, b"
                />
                <Textarea
                    id="workflow-transform-expression"
                    v-model="expression"
                    rows="3"
                    class="font-mono text-xs"
                    data-testid="workflow-transform-expression"
                    placeholder='concat(a, " ", b)'
                />
                <p v-if="expressionProblem" class="text-destructive text-xs">{{ expressionProblem }}</p>
            </section>

            <section v-if="node.kind === 'branch'" class="flex flex-col gap-2">
                <h3 class="text-muted-foreground text-[11px] font-medium tracking-wide uppercase">Condition</h3>
                <template v-if="branchPreset">
                    <p class="text-muted-foreground text-xs">
                        Wire the priority into “Value”. What passes goes out of “Yes”; everything else out of “No”.
                    </p>
                    <Select v-model="branchChoice">
                        <SelectTrigger class="w-full" data-testid="workflow-branch-preset">
                            <SelectValue placeholder="Edited by hand" />
                        </SelectTrigger>
                        <SelectContent>
                            <SelectItem v-for="choice in branchPreset.choices" :key="choice.id" :value="choice.id">
                                {{ choice.label }}
                            </SelectItem>
                        </SelectContent>
                    </Select>
                </template>
                <p class="text-muted-foreground text-xs">
                    What arrives is called <code>value</code>. When this is true the value goes out of “Yes”, and out of
                    “No” when it is not.
                </p>
                <Textarea
                    id="workflow-branch-condition"
                    v-model="condition"
                    rows="2"
                    class="font-mono text-xs"
                    data-testid="workflow-branch-condition"
                    placeholder="value"
                />
                <p v-if="expressionProblem" class="text-destructive text-xs">{{ expressionProblem }}</p>
            </section>

            <section v-if="node.kind === 'ask'" class="flex flex-col gap-2">
                <h3 class="text-muted-foreground text-[11px] font-medium tracking-wide uppercase">The question</h3>
                <p class="text-muted-foreground text-xs">
                    The run stops here and waits. The question reaches the owner in the notification centre, so it
                    survives nobody being at the keyboard.
                </p>
                <Textarea
                    id="workflow-ask-question"
                    rows="2"
                    data-testid="workflow-ask-question"
                    :model-value="String(node.config.question ?? '')"
                    placeholder="File this in the day's note?"
                    @update:model-value="change({ question: String($event ?? '') })"
                />
            </section>

            <!--
                The notify step's appearance. Two ports, drawn as the controls they are about rather
                than as the text boxes the generic binding section would give them.
            -->
            <section v-if="node.kind === 'notify'" class="flex flex-col gap-2">
                <h3 class="text-muted-foreground text-[11px] font-medium tracking-wide uppercase">How it looks</h3>
                <p class="text-muted-foreground text-xs">
                    The glyph on the row in the notification centre, and what colour it is drawn in. Nothing here means
                    anything on its own — use the colour for whatever “this one matters more” means in this workflow.
                </p>

                <Label class="text-xs">Icon</Label>
                <!--
                    A wired icon wins over anything chosen here, so the button stands aside rather
                    than offering a choice the run would ignore — the same rule, and the same reason,
                    as the create step's type list above.
                -->
                <p v-if="wiredInputs.has('icon')" class="text-muted-foreground text-xs">
                    Wired in from the canvas: whatever reaches this input is used as a lucide icon name.
                </p>
                <div v-else class="flex items-center gap-2">
                    <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        class="gap-2"
                        data-testid="workflow-notify-icon"
                        @click="chooseIcon()"
                    >
                        <component :is="props.icon(notifyIconName)" class="size-4" />
                        {{ notifyIcon ?? "Default" }}
                    </Button>
                    <Button
                        v-if="notifyIcon"
                        type="button"
                        size="sm"
                        variant="ghost"
                        data-testid="workflow-notify-icon-clear"
                        @click="bind('icon', undefined)"
                    >
                        Reset
                    </Button>
                </div>

                <Label class="text-xs">Colour</Label>
                <p v-if="wiredInputs.has('color')" class="text-muted-foreground text-xs">
                    Wired in from the canvas: it has to arrive as one of
                    <span class="text-foreground">{{ labelColors.join(", ") }}</span
                    >, and anything else is ignored.
                </p>
                <!--
                    The shell's own eight swatches, drawn here rather than imported: `ColorSwatches`
                    lives in the client bundle and a plugin cannot reach it. The palette *names* are
                    in `@note/protocol` and the tokens behind them are inherited into this shadow
                    root, so the colours are the same eight a container is tagged with — which is the
                    part that has to agree.
                -->
                <div v-else class="flex flex-wrap items-center gap-1" role="group" aria-label="Colour">
                    <button
                        type="button"
                        :class="
                            cn(
                                'text-muted-foreground flex size-7 items-center justify-center rounded-md',
                                'hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent',
                                notifyColor === null && 'bg-accent text-accent-foreground'
                            )
                        "
                        aria-label="No colour"
                        data-tip="No colour"
                        data-testid="workflow-notify-color-none"
                        @click="bind('color', undefined)"
                    >
                        <Ban class="size-4" />
                    </button>
                    <button
                        v-for="name in labelColors"
                        :key="name"
                        type="button"
                        :class="
                            cn(
                                'flex size-7 items-center justify-center rounded-md',
                                'hover:bg-accent focus-visible:bg-accent',
                                notifyColor === name && 'ring-ring ring-offset-background ring-2 ring-offset-1'
                            )
                        "
                        :aria-label="name"
                        :aria-pressed="notifyColor === name"
                        :data-tip="name"
                        data-testid="workflow-notify-color"
                        :data-color="name"
                        @click="bind('color', name)"
                    >
                        <span class="size-4 rounded-full" :style="{ backgroundColor: `var(--note-label-${name})` }" />
                    </button>
                </div>
            </section>

            <!--
                Whether looking at the thing is the same as reading about it. Per step, because it is
                a property of what is being said: "a message arrived" is answered by opening the room,
                "the meeting starts in ten minutes" is not answered by having the calendar open.
            -->
            <section v-if="node.kind === 'notify'" class="flex flex-col gap-2">
                <h3 class="text-muted-foreground text-[11px] font-medium tracking-wide uppercase">When it is read</h3>
                <div class="flex items-center justify-between gap-3">
                    <Label for="workflow-notify-read-when-opened" class="text-xs">Mark read when opened</Label>
                    <Switch
                        id="workflow-notify-read-when-opened"
                        :model-value="node.config.readWhenOpened === true"
                        data-testid="workflow-notify-read-when-opened"
                        @update:model-value="change({ readWhenOpened: $event === true })"
                    />
                </div>
                <p class="text-muted-foreground text-xs">
                    Read as soon as what it is about is on screen in a window in front of you — the container wired into
                    <span class="text-foreground">About</span>, or the room or folder it is in. Its desktop notification
                    is skipped then too.
                </p>
            </section>

            <!--
                Container inputs (ADR 0056). Not editable here by design: a container is a box on the
                canvas, so this section says which one — or, when nothing is wired, says where to get
                one.
            -->
            <section v-if="containerPorts.length > 0" class="flex flex-col gap-2">
                <h3 class="text-muted-foreground text-[11px] font-medium tracking-wide uppercase">Containers</h3>
                <div v-for="port in containerPorts" :key="port.id" class="flex flex-col gap-1">
                    <Label class="text-xs">
                        {{ port.label }}
                        <span
                            v-if="port.required"
                            :class="answered(port) ? 'text-muted-foreground/60' : 'text-destructive'"
                        >
                            *
                        </span>
                    </Label>
                    <p v-if="wiredInputs.has(port.id)" class="text-muted-foreground text-xs">
                        Wired in from the canvas.
                    </p>
                    <p v-else class="text-muted-foreground text-xs">
                        Drag a container from the sidebar onto the canvas and wire it in here.
                    </p>
                    <p v-if="port.description" class="text-muted-foreground text-xs">{{ port.description }}</p>
                </div>
            </section>

            <!--
                Bindings. Every input that has no wire and is not a container can be answered here
                instead of being wired from somewhere that does not exist yet.
            -->
            <section v-if="bindable.length > 0" class="flex flex-col gap-2">
                <h3 class="text-muted-foreground text-[11px] font-medium tracking-wide uppercase">Fixed inputs</h3>
                <!--
                    Said here because here is where somebody is when they want the other one. A value
                    typed in takes that input's dot off the box — the two are alternatives, not a
                    value and an override — so the way back to a wire is to empty the box.
                -->
                <p class="text-muted-foreground text-xs">
                    A value set here takes that input's dot off the box. Clear it to wire the input instead.
                </p>
                <div v-for="port in bindable" :key="port.id" class="flex flex-col gap-1">
                    <Label class="text-xs" :for="`workflow-binding-${port.id}`">
                        {{ port.label }}
                        <span
                            v-if="port.required"
                            :class="answered(port) ? 'text-muted-foreground/60' : 'text-destructive'"
                        >
                            *
                        </span>
                    </Label>

                    <Input
                        :id="`workflow-binding-${port.id}`"
                        class="h-8 text-sm"
                        :data-testid="`workflow-binding-${port.id}`"
                        :model-value="String(bindings[port.id] ?? '')"
                        @update:model-value="bind(port.id, $event)"
                    />
                    <p v-if="port.description" class="text-muted-foreground text-xs">{{ port.description }}</p>
                </div>
            </section>

            <!-- The expression help, where the expressions are. -->
            <details v-if="node.kind === 'transform' || node.kind === 'branch'" class="text-xs">
                <summary class="text-muted-foreground cursor-pointer select-none">Functions</summary>
                <dl class="mt-2 flex flex-col gap-1">
                    <div v-for="entry in functionDocs" :key="entry.name">
                        <dt class="font-mono">{{ entry.signature }}</dt>
                        <dd class="text-muted-foreground">{{ entry.description }}</dd>
                    </div>
                </dl>
            </details>
        </div>
    </ScrollArea>
</template>
