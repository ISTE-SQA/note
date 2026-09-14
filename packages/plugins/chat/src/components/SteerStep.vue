<script setup lang="ts">
import StepRow from "./StepRow.vue";
import type { ChatStep } from "@note/protocol";
import { MarkdownView } from "@note/editor-document/render";
import { CornerDownRight } from "@lucide/vue";

/**
 * Something the person wrote **while the turn was running**, on the rail where the agent read it.
 *
 * Not a prompt bubble against the right edge, because it is not a prompt: it did not start anything,
 * it changed the course of something already going, and the rows above and below it are the course.
 * Drawn as the person's own words all the same — the one row of the rail the reader wrote — so it is
 * set apart from the model's narration by a tinted box rather than by muted text.
 */
defineProps<{
    step: Extract<ChatStep, { kind: "steer" }>;
    first: boolean;
    last: boolean;
}>();
</script>

<template>
    <StepRow :first="first" :last="last" :expanded="true">
        <template #icon>
            <CornerDownRight />
        </template>

        <div
            class="mb-1 w-fit max-w-full rounded-lg bg-secondary px-2 py-1 text-xs text-secondary-foreground"
            data-testid="agent-steer"
        >
            <MarkdownView :source="step.text" />
        </div>
    </StepRow>
</template>
