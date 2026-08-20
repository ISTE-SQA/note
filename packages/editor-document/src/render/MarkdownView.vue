<script setup lang="ts">
import type { EmbedRenderer } from "../editor/widgets";
import { renderMarkdown, type RenderOptions } from "./nodes";
import { computed, h } from "vue";

/**
 * Rendered markdown, read-only — the `embed` render mode of the container contract (§5), the
 * exportable projection, and the way the agent's answers are shown.
 *
 * Deliberately not the editor with `readonly: true`. An embedded document must not carry an editor's
 * weight or its chrome, and the render service has no business loading CodeMirror to produce a PDF.
 */
const props = defineProps<{
    source: string;
    embed?: EmbedRenderer;
    /** Names an embed that will not be mounted. See `RenderOptions.embedLabel`. */
    embedLabel?: (containerId: string) => string | undefined;
}>();

const options = computed<RenderOptions>(() => ({
    ...(props.embed ? { embed: props.embed } : {}),
    ...(props.embedLabel ? { embedLabel: props.embedLabel } : {})
}));

const Rendered = () =>
    h("div", { class: "note-markdown", "data-slot": "markdown-view" }, renderMarkdown(props.source, options.value));
</script>

<template>
    <Rendered />
</template>
