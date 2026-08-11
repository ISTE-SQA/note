<script setup lang="ts">
import type { EmbedRenderer } from "../editor/widgets";
import { renderBlocks } from "./nodes";
import { toAst } from "@note/editor-model";
import { computed, h } from "vue";

/**
 * Rendered markdown, read-only — the `embed` render mode of the container contract (§5), the
 * exportable projection, and the way the agent's answers are shown.
 *
 * Deliberately not the editor with `readonly: true`. An embedded document must not carry an editor's
 * weight or its chrome, and the render service has no business loading CodeMirror to produce a PDF.
 */
const props = defineProps<{ source: string; embed?: EmbedRenderer }>();

const ast = computed(() => toAst(props.source));

const Rendered = () =>
    h(
        "div",
        { class: "note-markdown", "data-slot": "markdown-view" },
        renderBlocks(ast.value.blocks, props.embed ? { embed: props.embed } : {})
    );
</script>

<template>
    <Rendered />
</template>
