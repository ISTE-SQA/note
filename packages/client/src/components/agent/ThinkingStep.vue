<script setup lang="ts">
import StepRow from "@/components/agent/StepRow.vue";
import type { ChatStep } from "@note/protocol";
import { Brain, ChevronRight } from "@lucide/vue";
import { computed, ref } from "vue";

/**
 * The model's reasoning (Note.md §8.1 asks for visible thinking).
 *
 * Collapsed by default and expandable, because thinking is context for an answer rather than the
 * answer: it is worth being able to check *why* the agent searched for what it searched for, and not
 * worth pushing the reply below the fold every time.
 *
 * **Collapsed while it streams, too** (2026-08-20). It used to open itself for the duration of the
 * thinking and shut again when the answer arrived, on the grounds that a box saying "thinking…" for
 * eight seconds tells you nothing. But a paragraph growing under the prompt for twenty seconds and
 * then vanishing is not a calmer thing to watch, and it moves everything below it twice. The row
 * already carries the evidence that something is happening: the brain pulses, the seconds count, and
 * the last line the model thought runs along it. What is open stays open — this only decides how it
 * starts.
 */
const props = defineProps<{
    step: Extract<ChatStep, { kind: "thinking" }>;
    streaming: boolean;
    first: boolean;
    last: boolean;
}>();

const open = ref(false);

/** The last line, as the collapsed summary: it is the most recent thing the model was thinking. */
const tail = computed(() => {
    const lines = props.step.text.trim().split("\n").filter(Boolean);
    return lines.at(-1) ?? "";
});
</script>

<template>
    <StepRow :first="first" :last="last" :expanded="open">
        <template #icon>
            <Brain :class="streaming && 'animate-pulse'" />
        </template>

        <!-- The chevron is the last thing in the row, not the first. It is the row's *control*, and a
             column of them down the left edge pushes every label two characters in and makes the rail
             read as two lines instead of one. On the right it lines up with the durations. -->
        <button
            type="button"
            class="group flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
            :aria-expanded="open"
            data-testid="agent-thinking"
            @click="open = !open"
        >
            <span class="shrink-0 font-medium">{{ streaming ? "Thinking" : "Thought" }}</span>
            <span v-if="step.seconds" class="shrink-0 tabular-nums">· {{ step.seconds }}s</span>
            <span v-if="!open && tail" class="min-w-0 flex-1 truncate opacity-70">{{ tail }}</span>
            <span v-else class="flex-1" />
            <ChevronRight class="size-3.5 shrink-0 transition-transform" :class="open && 'rotate-90'" />
        </button>

        <p v-if="open" class="mb-1 pl-1.5 text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground">
            {{ step.text }}
        </p>
    </StepRow>
</template>
