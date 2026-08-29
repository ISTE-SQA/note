<script setup lang="ts">
import StepRow from "./StepRow.vue";
import type { ChatStep } from "@note/protocol";
import { Brain, ChevronRight, LoaderCircle } from "@lucide/vue";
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
 * then vanishing is not a calmer thing to watch, and it moves everything below it twice. What is open
 * stays open — this only decides how it starts.
 *
 * **And a collapsed row shows no reasoning at all** (2026-08-29). It used to run the last line the
 * model had thought along the row, truncated, as a summary. That is the same paragraph put back a
 * clause at a time: the line changes on nearly every token, so the one row that is meant to be the
 * calm version of the thinking was the most restless thing on the screen — and a sentence cut off
 * mid-clause reads as a claim rather than as a sample, which is a bad way to show reasoning nobody
 * asked to see. A spinner says the one thing the row is for: it is still going. The seconds say how
 * long, and the chevron says the text is there for anybody who wants it.
 */
const props = defineProps<{
    step: Extract<ChatStep, { kind: "thinking" }>;
    streaming: boolean;
    first: boolean;
    last: boolean;
}>();

const open = ref(false);

/**
 * A round that has not produced a token yet is drawn as this row, empty.
 *
 * The first token of a real turn can be half a minute away — the system prompt is long, the skills
 * are read into it, and the model is shared — and what stood there in the meantime was a row saying
 * "Working…" that was then *replaced* by a finished "Thought · 20.6s". So the one thing on screen
 * during the longest part of a turn said nothing about what was happening, and the thinking appeared
 * only once it was over. It is the same row from the first second now: it starts empty, it fills in,
 * and nothing is swapped for anything.
 *
 * With no text there is nothing to expand, so the row is not a button and has no chevron. A control
 * that opens an empty box is worse than no control.
 */
const readable = computed(() => props.step.text.trim().length > 0);
</script>

<template>
    <StepRow :first="first" :last="last" :expanded="open">
        <!-- Spinning while it thinks, a brain once it has: the two are the same row in two states,
             and the spinner is the only thing on it that has to say "still going". -->
        <template #icon>
            <LoaderCircle v-if="streaming" class="animate-spin" />
            <Brain v-else />
        </template>

        <!-- The chevron is the last thing in the row, not the first. It is the row's *control*, and a
             column of them down the left edge pushes every label two characters in and makes the rail
             read as two lines instead of one. On the right it lines up with the durations. -->
        <component
            :is="readable ? 'button' : 'div'"
            :type="readable ? 'button' : undefined"
            class="group flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left text-xs text-muted-foreground transition-colors"
            :class="readable && 'hover:bg-accent/60 hover:text-foreground'"
            :aria-expanded="readable ? open : undefined"
            data-testid="agent-thinking"
            @click="readable && (open = !open)"
        >
            <span class="shrink-0 font-medium">{{ streaming ? "Thinking" : "Thought" }}</span>
            <span v-if="step.seconds" class="shrink-0 tabular-nums">· {{ step.seconds }}s</span>
            <span class="flex-1" />
            <ChevronRight v-if="readable" class="size-3.5 shrink-0 transition-transform" :class="open && 'rotate-90'" />
        </component>

        <p
            v-if="open && readable"
            class="mb-1 pl-1.5 text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground"
        >
            {{ step.text }}
        </p>
    </StepRow>
</template>
