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
 * worth pushing the reply below the fold every time. While it is still streaming it stays open and
 * scrolled to its end — an unopenable box that says "thinking…" for eight seconds tells you nothing,
 * and the words going past are the only evidence anything is happening.
 */
const props = defineProps<{
    step: Extract<ChatStep, { kind: "thinking" }>;
    streaming: boolean;
    first: boolean;
    last: boolean;
}>();

const open = ref(false);
const showing = computed(() => open.value || props.streaming);

/** The last line, as the collapsed summary: it is the most recent thing the model was thinking. */
const tail = computed(() => {
    const lines = props.step.text.trim().split("\n").filter(Boolean);
    return lines.at(-1) ?? "";
});
</script>

<template>
    <StepRow :first="first" :last="last" :expanded="showing">
        <template #icon>
            <Brain :class="streaming && 'animate-pulse'" />
        </template>

        <!-- The chevron is the last thing in the row, not the first. It is the row's *control*, and a
             column of them down the left edge pushes every label two characters in and makes the rail
             read as two lines instead of one. On the right it lines up with the durations. -->
        <button
            type="button"
            class="group flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
            :aria-expanded="showing"
            data-testid="agent-thinking"
            @click="open = !open"
        >
            <span class="shrink-0 font-medium">{{ streaming ? "Thinking" : "Thought" }}</span>
            <span v-if="step.seconds" class="shrink-0 tabular-nums">· {{ step.seconds }}s</span>
            <span v-if="!showing && tail" class="min-w-0 flex-1 truncate opacity-70">{{ tail }}</span>
            <span v-else class="flex-1" />
            <ChevronRight class="size-3.5 shrink-0 transition-transform" :class="showing && 'rotate-90'" />
        </button>

        <p v-if="showing" class="mb-1 pl-1.5 text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground">
            {{ step.text }}
        </p>
    </StepRow>
</template>
