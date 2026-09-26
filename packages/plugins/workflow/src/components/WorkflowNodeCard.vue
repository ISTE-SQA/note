<script setup lang="ts">
import { Handle, Position } from "@vue-flow/core";
import type { Risk, WorkflowNodeKind, WorkflowNodeState, WorkflowPort } from "@note/protocol";
import { computed, type Component } from "vue";

/**
 * One box on the canvas (Note.md §8.2, ADR 0037).
 *
 * Three things are drawn on it that are not decoration:
 *
 *  - **The risk class**, in words, on every node that calls an operation. ADR 0037's promise is that
 *    "a workflow's total authority is readable off the graph without running it", and that is only
 *    true if the graph *says so* — a canvas of identical grey boxes, one of which deletes things, is
 *    a canvas nobody can audit.
 *  - **The problem**, underneath, in the destructive colour. It is the planner's own sentence, and
 *    the planner is the code the runner runs, so what the canvas complains about is exactly what
 *    would have failed.
 *  - **The last run's outcome**, while a run is being replayed: a ring around the box and its summary
 *    in place of the description, which is what makes "why did it not file the mail" answerable by
 *    looking rather than by reading a log.
 */

const props = defineProps<{
    id: string;
    data: {
        kind: WorkflowNodeKind;
        label: string;
        detail: string;
        icon: string;
        risk?: Risk;
        /**
         * The input ports that have an answer — a wire, or a value in the node's own configuration.
         * Only the required ones are drawn differently for it; see the star below.
         */
        answered?: Set<string>;
        /**
         * The input ports answered by the node's **own configuration**, with no wire on them.
         *
         * These get **no handle**. A dot invites a wire, and a wire into a port that is already
         * answered here is a second answer to a question that has one — which is the thing the canvas
         * then has to resolve behind somebody's back (`connect` used to clear the value the wire
         * superseded). Take the dot away and the situation cannot arise: a value set in the panel and
         * a value on a wire become alternatives you choose between, in one place, rather than two
         * answers with a precedence rule nobody can see.
         *
         * The **row stays**, greyed. It is what tells a reader that the input exists and is dealt
         * with — the alternative is a port that silently vanishes, which is the same confusion the
         * other way round.
         */
        fixed?: Set<string>;
        inputs: WorkflowPort[];
        outputs: WorkflowPort[];
        problems: string[];
        /** Set while a run is being shown on the canvas. */
        outcome?: { state: WorkflowNodeState; summary: string };
    };
    selected?: boolean;
    /** `ctx.ui.icon`: a step's glyph is named by the server's catalogue, not by this bundle. */
    icon: (name: string) => Component;
}>();

/**
 * The accent for a node's kind.
 *
 * By kind rather than by risk, because kind is what a reader scans for — "where does the model sit,
 * where does it branch" — and risk is already spelled out in words beside it. Every value is a design
 * token, so a node looks like the rest of the product in both themes and follows a theme change with
 * no work here.
 */
const accent = computed(() => {
    switch (props.data.kind) {
        case "trigger":
            return "text-brand";
        case "analyze":
            return "text-chart-4";
        case "agent":
            return "text-chart-5";
        case "operate":
            return "text-chart-1";
        case "branch":
        case "ask":
            return "text-chart-3";
        case "notify":
            return "text-chart-2";
        default:
            return "text-muted-foreground";
    }
});

const outcomeRing = computed(() => {
    switch (props.data.outcome?.state) {
        case "done":
            return "ring-2 ring-chart-2";
        case "error":
            return "ring-2 ring-destructive";
        case "awaiting":
            return "ring-2 ring-chart-3";
        case "skipped":
            // Dimmed rather than ringed: the arm a branch did not take is the commonest thing on a
            // replayed canvas, and ringing it would compete with the path that actually ran.
            return "opacity-50";
        default:
            return "";
    }
});

/**
 * A node says what class it runs at.
 *
 * `confirm` no longer means "stops the run to ask" (ADR 0035): a step somebody picked, wired and
 * switched on is approved by having been drawn, so it runs unattended like the rest. The badge stays
 * — in the heavier colour — because that is exactly when a reader wants to know: this is the class
 * the chat always stops for, and here it will not.
 *
 * The `ask` node is the exception, and its own kind is what says so. It is the one step left that
 * puts a question to the owner.
 */
const riskLabel = computed(() => {
    if (props.data.kind === "ask") {
        return "asks the owner";
    }
    switch (props.data.risk) {
        case "confirm":
            return "runs without asking";
        case "write":
            return "changes things";
        case "read":
            return "reads only";
        default:
            return undefined;
    }
});

const riskTone = computed(() =>
    props.data.risk === "confirm"
        ? "text-chart-3"
        : props.data.risk === "write"
          ? "text-chart-1"
          : "text-muted-foreground/70"
);

/**
 * Where the port rows begin and how far apart they are.
 *
 * Shared between the handles — absolutely positioned, because vue-flow measures a handle against the
 * node's own box and it therefore cannot be a child of the row it belongs to — and the labels, which
 * are in normal flow. Two numbers in one place, so a dot can never drift away from its word.
 */
const portTop = 6;
const portStep = 22;

const rows = computed(() => Math.max(props.data.inputs.length, props.data.outputs.length));

const offset = (index: number): string => `${portTop + index * portStep + portStep / 2}px`;
</script>

<template>
    <div
        class="border-border bg-card text-card-foreground w-60 rounded-lg border shadow-sm transition-shadow select-none"
        :class="[outcomeRing, selected ? 'ring-ring ring-2' : '']"
        :data-testid="`workflow-node-${id}`"
        :data-node-kind="data.kind"
    >
        <header class="border-border/60 flex items-center gap-2 border-b px-3 py-2">
            <component :is="props.icon(data.icon)" class="size-4 shrink-0" :class="accent" />
            <span class="min-w-0 truncate text-sm font-medium" :title="data.label">{{ data.label }}</span>
            <span v-if="riskLabel" class="ml-auto shrink-0 text-[10px] whitespace-nowrap" :class="riskTone">
                {{ riskLabel }}
            </span>
        </header>

        <div class="relative" :style="{ paddingTop: `${portTop}px`, paddingBottom: `${portTop}px` }">
            <div
                v-for="row in rows"
                :key="row"
                class="flex items-center justify-between gap-3 px-3"
                :style="{ height: `${portStep}px` }"
            >
                <span
                    class="min-w-0 truncate text-[11px]"
                    :class="
                        data.fixed?.has(data.inputs[row - 1]?.id ?? '')
                            ? 'text-muted-foreground/50 italic'
                            : 'text-muted-foreground'
                    "
                    :title="
                        data.fixed?.has(data.inputs[row - 1]?.id ?? '')
                            ? 'Set in this step, in the side panel.'
                            : data.inputs[row - 1]?.description
                    "
                >
                    {{ data.inputs[row - 1]?.label ?? "" }}
                    <!--
                        Required, and **red only while it is unanswered**.

                        The star used to be red whenever the port was required, so a step whose every
                        input was wired correctly wore three red marks for ever — in a canvas where
                        red is the colour of the sentences under the box that say what is wrong with
                        it. A permanent alarm is not an alarm. The star still says "this one is not
                        optional", because that is worth knowing about a port that *is* answered too;
                        the colour is what says whether anybody has answered it yet.
                    -->
                    <span
                        v-if="data.inputs[row - 1]?.required && !data.fixed?.has(data.inputs[row - 1]!.id)"
                        :class="
                            data.answered?.has(data.inputs[row - 1]!.id)
                                ? 'text-muted-foreground/60'
                                : 'text-destructive'
                        "
                    >
                        *
                    </span>
                </span>
                <span class="text-muted-foreground min-w-0 truncate text-right text-[11px]">
                    {{ data.outputs[row - 1]?.label ?? "" }}
                </span>
            </div>

            <!-- No dot where the value is set inside the node. See `fixed` above. -->
            <template v-for="(port, index) in data.inputs" :key="`in-${port.id}`">
                <Handle
                    v-if="!data.fixed?.has(port.id)"
                    :id="port.id"
                    type="target"
                    :position="Position.Left"
                    class="!border-background !size-2.5 !border-2"
                    :class="port.type === 'control' ? '!bg-muted-foreground' : '!bg-brand'"
                    :style="{ top: offset(index) }"
                    :data-port="port.id"
                    :data-tip="`${port.label} — ${port.type}`"
                />
            </template>
            <Handle
                v-for="(port, index) in data.outputs"
                :id="port.id"
                :key="`out-${port.id}`"
                type="source"
                :position="Position.Right"
                class="!border-background !size-2.5 !border-2"
                :class="
                    port.id === 'failed'
                        ? '!bg-destructive'
                        : port.type === 'control'
                          ? '!bg-muted-foreground'
                          : '!bg-brand'
                "
                :style="{ top: offset(index) }"
                :data-port="port.id"
                :data-tip="`${port.label} — ${port.type}`"
            />
        </div>

        <footer class="border-border/60 border-t px-3 py-2">
            <p v-if="data.outcome" class="text-muted-foreground truncate text-xs" :title="data.outcome.summary">
                {{ data.outcome.summary || data.outcome.state }}
            </p>
            <p v-else-if="data.detail" class="text-muted-foreground line-clamp-2 text-xs" :title="data.detail">
                {{ data.detail }}
            </p>
            <p v-else class="text-muted-foreground/70 text-xs italic">Not configured yet</p>

            <p v-for="problem in data.problems" :key="problem" class="text-destructive mt-1 text-[11px]">
                {{ problem }}
            </p>
        </footer>
    </div>
</template>
