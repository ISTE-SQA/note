<script setup lang="ts">
import type { WorkflowNodeTemplate, WorkflowPort } from "@note/protocol";
import { computed, type Component } from "vue";

/**
 * What a picker row will actually put on the canvas (Note.md §8.2, ADR 0037).
 *
 * ### Why a card and not the tooltip that was here
 *
 * The row used to carry `data-tip` with the template's one-sentence description, which answers *what
 * is this* and none of the questions somebody choosing a step is really asking: **what does it need
 * from me, what will it give me, and is it allowed to change anything.** Those are the three facts
 * that decide whether a step is the right one, and all three were only discoverable by adding it,
 * clicking it, and reading the properties panel — then deleting it again when the answer was no.
 *
 * They are already in hand. The catalogue entry carries its full port lists (that is why it is the
 * same object the canvas and the runner read) and its risk class, so this costs a request of nothing
 * and shows the node before it exists.
 *
 * ### It is drawn as the box, not as a list of facts
 *
 * Same header, same port rows, same risk word in the same corner as `WorkflowNodeCard.vue`, because
 * the point is recognition: what is under the pointer is a picture of what will be on the canvas a
 * click later. A table of the same information would be more compact and would have to be read.
 *
 * The ports are capped at six a side with a count for the remainder — an operation with twenty
 * arguments exists, and a preview taller than the panel it hangs off is worse than one that says
 * "and eleven more".
 */

const props = defineProps<{
    template: WorkflowNodeTemplate;
    /** `ctx.ui.icon`: the catalogue names its glyphs at runtime, so the shell resolves them. */
    icon: (name: string) => Component;
    /** Viewport coordinates. Fixed, because the panel it hangs off scrolls and the card must not. */
    at: { left: number; top: number };
}>();

const shown = 6;

const inputs = computed(() => props.template.inputs.filter((port) => port.type !== "control"));
const outputs = computed(() => props.template.outputs.filter((port) => port.type !== "control"));

/** The same words the card uses, for the same reason — see `WorkflowNodeCard` (ADR 0035). */
const riskLabel = computed(() => {
    if (props.template.kind === "ask") {
        return "asks the owner";
    }
    switch (props.template.risk) {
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
    props.template.risk === "confirm"
        ? "text-chart-3"
        : props.template.risk === "write"
          ? "text-chart-1"
          : "text-muted-foreground/70"
);

/** A port's type, in the words the wire uses. `any` is the one that needs explaining. */
function typeWord(port: WorkflowPort): string {
    return port.type === "any" ? "anything" : port.type;
}
</script>

<template>
    <!--
        `position: fixed` and not `absolute`, which is the whole of why this renders where it is
        pointed at: the picker is inside a `ScrollArea` inside a flex column, so an absolutely
        positioned child is laid out against whichever of those turns out to be the nearest positioned
        ancestor — which is not the viewport, and the card lands at the bottom of the panel.
    -->
    <div
        class="border-border bg-popover text-popover-foreground pointer-events-none fixed z-50 w-72 rounded-lg border shadow-lg"
        :style="{ left: `${at.left}px`, top: `${at.top}px` }"
        data-testid="workflow-template-preview"
        role="tooltip"
    >
        <header class="border-border/60 flex items-center gap-2 border-b px-3 py-2">
            <component
                :is="props.icon(template.icon ?? 'square-function')"
                class="text-muted-foreground size-4 shrink-0"
            />
            <span class="min-w-0 flex-1 truncate text-sm font-medium">{{ template.label }}</span>
            <span v-if="riskLabel" class="shrink-0 text-[10px] whitespace-nowrap" :class="riskTone">
                {{ riskLabel }}
            </span>
        </header>

        <p v-if="template.description" class="text-muted-foreground px-3 py-2 text-xs">
            {{ template.description }}
        </p>

        <div v-if="inputs.length > 0 || outputs.length > 0" class="border-border/60 flex gap-3 border-t px-3 py-2">
            <div class="min-w-0 flex-1">
                <h4 class="text-muted-foreground pb-1 text-[10px] font-medium tracking-wide uppercase">Takes</h4>
                <p v-if="inputs.length === 0" class="text-muted-foreground/70 text-[11px] italic">nothing</p>
                <p
                    v-for="port in inputs.slice(0, shown)"
                    :key="port.id"
                    class="truncate text-[11px]"
                    :title="port.description"
                >
                    {{ port.label }}<span v-if="port.required" class="text-destructive">*</span>
                    <span class="text-muted-foreground/70"> · {{ typeWord(port) }}</span>
                </p>
                <p v-if="inputs.length > shown" class="text-muted-foreground/70 text-[11px]">
                    and {{ inputs.length - shown }} more
                </p>
            </div>

            <div class="bg-border w-px shrink-0" />

            <div class="min-w-0 flex-1">
                <h4 class="text-muted-foreground pb-1 text-[10px] font-medium tracking-wide uppercase">Gives</h4>
                <p v-if="outputs.length === 0" class="text-muted-foreground/70 text-[11px] italic">nothing</p>
                <p v-for="port in outputs.slice(0, shown)" :key="port.id" class="truncate text-[11px]">
                    {{ port.label }}
                    <span class="text-muted-foreground/70"> · {{ typeWord(port) }}</span>
                </p>
                <p v-if="outputs.length > shown" class="text-muted-foreground/70 text-[11px]">
                    and {{ outputs.length - shown }} more
                </p>
            </div>
        </div>

        <!-- The technical name, for an operation. It is what the node's own detail line will read. -->
        <p
            v-if="template.kind === 'operate'"
            class="border-border/60 text-muted-foreground/70 truncate border-t px-3 py-1.5 font-mono text-[10px]"
        >
            {{ String(template.config.operation ?? "") }}
        </p>
    </div>
</template>
