<script setup lang="ts">
import { checkExpression, functionDocs, shapeOf, type NodeContext } from "@note/container-model";
import { Button } from "@note/ui/button";
import { Input } from "@note/ui/input";
import { Label } from "@note/ui/label";
import { ScrollArea } from "@note/ui/scroll-area";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@note/ui/select";
import { Textarea } from "@note/ui/textarea";
import type { AgentModel, WorkflowNode, WorkflowNodeTemplate, WorkflowPort } from "@note/protocol";
import { Trash2 } from "@lucide/vue";
import { computed, ref, watch } from "vue";
import { ContainerField, SchemaFields, type ContainerPicking } from "@note/ui/schema-form";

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
    /** Which of this node's inputs already have a wire, so the panel offers no binding for them. */
    wiredInputs: Set<string>;
    problems: string[];
    /** How a container-valued field reaches the tree: the shell's picker, through `ctx`. */
    picking: ContainerPicking;
}>();

const emit = defineEmits<{
    configure: [config: Record<string, unknown>];
    rename: [label: string | undefined];
    remove: [];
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

/** Inputs a person may answer here: everything that is not control and is not already wired. */
const bindable = computed(() =>
    shape.value.inputs.filter((port) => port.type !== "control" && !props.wiredInputs.has(port.id))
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
watch(
    () => props.node.id,
    () => {
        schemaText.value = JSON.stringify(props.node.config.schema ?? {}, null, 2);
        schemaProblem.value = undefined;
    }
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

/** A port's binding control: a container picker for a container port, a box for everything else. */
function bindingKind(port: WorkflowPort): "container" | "boolean" | "text" {
    return port.type === "container" ? "container" : port.type === "boolean" ? "boolean" : "text";
}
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
                Bindings. Every input that has no wire can be answered here instead, which is how a
                folder gets picked rather than wired from somewhere that does not exist yet.
            -->
            <section v-if="bindable.length > 0" class="flex flex-col gap-2">
                <h3 class="text-muted-foreground text-[11px] font-medium tracking-wide uppercase">Fixed inputs</h3>
                <div v-for="port in bindable" :key="port.id" class="flex flex-col gap-1">
                    <Label class="text-xs" :for="`workflow-binding-${port.id}`">
                        {{ port.label }}
                        <span v-if="port.required" class="text-destructive">*</span>
                    </Label>

                    <ContainerField
                        v-if="bindingKind(port) === 'container'"
                        :id="`workflow-binding-${port.id}`"
                        :picking="picking"
                        :value="String(bindings[port.id] ?? '')"
                        container-type=""
                        :label="port.label"
                        @update:value="bind(port.id, $event)"
                    />
                    <Input
                        v-else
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
