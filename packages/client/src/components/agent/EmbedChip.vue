<script setup lang="ts">
import { openContainer } from "@/components/search/navigate";
import { containersById, ensureContainer } from "@/state/containers";
import { FileText } from "@lucide/vue";
import { computed, onMounted } from "vue";

/**
 * A container the agent referred to, inside one of its answers.
 *
 * Rendering the container itself inline — which is what an embed means in a document — would be wrong
 * here: the panel is a narrow column beside the work, and a whole document rendered into it would
 * bury the sentence that mentioned it. A chip says what is meant, in the flow of the text, and opens
 * the real thing in a tab on click.
 *
 * It resolves its own title, because an answer may name a container the sidebar has never loaded —
 * the agent searched for it, the user has not been near it.
 */
const props = defineProps<{ containerId: string }>();

const container = computed(() => containersById.get(props.containerId));

onMounted(() => {
    void ensureContainer(props.containerId).catch(() => {
        // Deleted since, or never readable: the chip keeps its fallback label and still opens, which
        // is where the user finds out. A missing title is not worth a message of its own.
    });
});
</script>

<template>
    <!--
        Sized in `em` and aligned to the baseline, like the shell's own reference badge
        (`.note-reference`, `state/plugins.ts`): the chip is a word in a sentence, and one built out of
        fixed `text-sm`/`px-1.5` is a word two points too big that pushes the line it sits in apart from
        its neighbours. The two are the same thing seen in two surfaces and should read as one.
    -->
    <button
        type="button"
        class="inline-flex max-w-[22em] items-center gap-[0.3em] rounded-[0.5em] border bg-muted/60 px-[0.45em] py-[0.05em] align-baseline text-[0.9em] leading-normal transition-colors hover:bg-accent"
        data-testid="agent-embed"
        :data-container-id="containerId"
        @click="openContainer(containerId)"
    >
        <FileText class="size-[0.9em] shrink-0 text-muted-foreground" />
        <span class="min-w-0 truncate">{{ container?.title || "Open container" }}</span>
    </button>
</template>
