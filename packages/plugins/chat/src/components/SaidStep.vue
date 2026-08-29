<script setup lang="ts">
import StepRow from "./StepRow.vue";
import type { ChatStep } from "@note/protocol";
import type { EmbedRenderer } from "@note/editor-document";
import { MarkdownView } from "@note/editor-document/render";
import { MessageSquare } from "@lucide/vue";

/**
 * A sentence the model said **between two calls**, on the rail where it said it.
 *
 * A turn that takes six rounds narrates most of them — "Found the Samples directory. Now let me look
 * up the steps I need." — and that text arrives on the same stream as the answer. It used to be
 * appended to it, so the whole commentary of a turn was collected at the bottom of the transcript,
 * under the rail it was describing and in the place where the reply goes: six sentences about work
 * that was finished by the time anybody read them, in the past tense of a thing that had not
 * happened yet when it was written.
 *
 * So it is a row, and it is not collapsed. Thinking is hidden by default because it is context for an
 * answer that nobody asked for; this is the model addressing the person directly, which is the one
 * kind of text on the rail that was written to be read. Small and quiet, because it is still the
 * timeline and not the reply.
 */
defineProps<{
    step: Extract<ChatStep, { kind: "said" }>;
    /** The message's own embed renderer, so a container the model names mid-turn is still a chip. */
    embed?: EmbedRenderer;
    first: boolean;
    last: boolean;
}>();
</script>

<template>
    <StepRow :first="first" :last="last" :expanded="true">
        <template #icon>
            <MessageSquare />
        </template>

        <div class="text-muted-foreground mb-1 px-1.5 py-1 text-xs" data-testid="agent-said">
            <MarkdownView :source="step.text" :embed="embed" />
        </div>
    </StepRow>
</template>
