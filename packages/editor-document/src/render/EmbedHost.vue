<script setup lang="ts">
import type { EmbedRenderer } from "../editor/widgets";
import { onBeforeUnmount, onMounted, ref } from "vue";

/**
 * An embedded container inside rendered (non-editable) markdown.
 *
 * The mounting is the shell's, not ours — see `UiApi.embed`. Without a renderer, which is the case in
 * the render service and in tests, the reference is shown as text rather than nothing: a document
 * exported to PDF should not silently lose a section.
 */
const props = defineProps<{ containerId: string; render?: EmbedRenderer }>();

const host = ref<HTMLDivElement>();
const failed = ref(false);
let dispose: (() => void) | undefined;

onMounted(async () => {
    if (!props.render || !host.value) {
        return;
    }
    try {
        dispose = await props.render(props.containerId, host.value, { mode: "embed" });
    } catch {
        failed.value = true;
    }
});

onBeforeUnmount(() => dispose?.());
</script>

<template>
    <div class="note-embed" :data-note-embed="containerId">
        <div v-if="render && !failed" ref="host" class="note-embed-host"></div>
        <span v-else-if="failed" class="note-embed-failed">This container could not be loaded.</span>
        <span v-else class="note-embed-unmounted">!embed[{{ containerId }}]</span>
    </div>
</template>
