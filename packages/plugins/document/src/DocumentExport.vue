<script setup lang="ts">
import { MarkdownView, documentText } from "@note/editor-document";
import type { ContainerContext } from "@note/plugin-api";
import { onMounted, ref } from "vue";

/**
 * The exportable projection (§5, D13): what the render service loads to turn a document into a PDF,
 * an SVG or a PNG.
 *
 * Static by construction — no editor, no CodeMirror, no presence — because the render service drives
 * a headless browser and screenshots the result, and anything that settles asynchronously after the
 * first paint is a race it would lose. Embeds render as their reference here rather than mounting the
 * embedded container: exporting a subtree is the export action's decision, not this component's.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const source = ref("");
const ready = ref(false);

onMounted(async () => {
    const handle = await props.ctx.document(props.ctx.containerId);
    await handle.ready;
    source.value = documentText(handle.doc).toString();
    ready.value = true;
});
</script>

<template>
    <!-- The render service waits for this attribute rather than for a timeout. -->
    <div class="note-document-export" :data-export-ready="ready" data-testid="document-export">
        <MarkdownView :source="source" />
    </div>
</template>
