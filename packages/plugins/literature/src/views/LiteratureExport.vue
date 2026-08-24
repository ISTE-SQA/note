<script setup lang="ts">
import { formatCitation, readSource, sourceUrl, toBibtex } from "../lib/model";
import { proseText, type ContainerContext } from "@note/plugin-api";
import { MarkdownView } from "@note/editor-document/render";
import { computed, nextTick, ref, watchEffect } from "vue";

/**
 * A source, printed (§5): the citation, the abstract, our comment, and the entry itself.
 *
 * `data-export-ready` is what the render service waits for before it takes the picture
 * (`ExportView.whenProjectionReady`); without it an export of a source spent the readiness timeout
 * and failed. This view never set it, and now has something to wait for as well: the comment is a
 * document under the record (ADR 0024) and is fetched.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const title = computed(() => props.ctx.container.value.title);
const source = computed(() => readSource(props.ctx.container.value.config, title.value));

const comment = ref("");
const ready = ref(false);

watchEffect(async () => {
    const id = source.value.commentId;
    comment.value = id ? await proseText(props.ctx, id) : "";
    await nextTick();
    ready.value = true;
});
</script>

<template>
    <article
        class="bg-background p-4 text-foreground [&_h1]:text-[1.25rem] [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:bg-muted [&_pre]:p-2 [&_pre]:text-[0.75rem]"
        :data-export-ready="ready"
        data-testid="literature-export"
    >
        <h1>{{ title || "Untitled source" }}</h1>
        <p>{{ formatCitation(source, title) }}</p>
        <p v-if="sourceUrl(source)">{{ sourceUrl(source) }}</p>
        <p v-if="source.fields.abstract" class="max-w-[40rem]">{{ source.fields.abstract }}</p>
        <template v-if="comment.trim()">
            <h2>Comment</h2>
            <MarkdownView :source="comment" />
        </template>
        <pre>{{ toBibtex(source, title) }}</pre>
    </article>
</template>
