<script setup lang="ts">
import { formatCitation, readSource, sourceUrl, toBibtex } from "./model";
import { proseText, type ContainerContext } from "@note/plugin-api";
import { MarkdownView } from "@note/editor-document/render";
import { computed, ref, watchEffect } from "vue";

/** A source, printed (§5): the citation, the abstract, our comment, and the entry itself. */
const props = defineProps<{ ctx: ContainerContext }>();

const title = computed(() => props.ctx.container.value.title);
const source = computed(() => readSource(props.ctx.container.value.config, title.value));

/** The comment is a document under the record (ADR 0024), so it is fetched rather than read off the row. */
const comment = ref("");
watchEffect(async () => {
    const id = source.value.commentId;
    comment.value = id ? await proseText(props.ctx, id) : "";
});
</script>

<template>
    <article class="literature-export">
        <h1>{{ title || "Untitled source" }}</h1>
        <p>{{ formatCitation(source, title) }}</p>
        <p v-if="sourceUrl(source)">{{ sourceUrl(source) }}</p>
        <p v-if="source.fields.abstract" class="literature-export-abstract">{{ source.fields.abstract }}</p>
        <template v-if="comment.trim()">
            <h2>Comment</h2>
            <MarkdownView :source="comment" />
        </template>
        <pre>{{ toBibtex(source, title) }}</pre>
    </article>
</template>
