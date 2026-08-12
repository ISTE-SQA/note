<script setup lang="ts">
import type { EmbedRenderer } from "../editor/widgets";
import { onBeforeUnmount, onMounted, ref } from "vue";

/**
 * An embedded container inside rendered (non-editable) markdown.
 *
 * The mounting is the shell's, not ours — see `UiApi.embed`. Without a renderer, which is the case in
 * the render service and in tests, a placeholder is shown rather than nothing: a document exported to
 * PDF should not silently lose a section.
 *
 * What the placeholder must never be is the source. `!embed[019ff718-3a5e-7524-b39a-4ff21aeeb9d8]` is
 * what this used to print, and a uuid in the middle of a PDF is not a degraded rendering of an embed —
 * it is a leak of how embeds are stored, to a reader who cannot act on it. The caller passes a `label`
 * when it knows one (see `RenderOptions.embedLabel`); when it does not, "Embedded container" says the
 * true and useful part.
 */
const props = defineProps<{ containerId: string; render?: EmbedRenderer; label?: string }>();

const host = ref<HTMLDivElement>();
const failed = ref(false);
/**
 * What the host asked to be drawn around this embed, from `ContainerTypeImpl.embedChrome`.
 *
 * It has to be carried up here because the card is drawn on the *wrapper* and the shell is handed the
 * element inside it — so the attribute it sets lands one level below the border it is meant to remove,
 * and an embedded table inside an embedded document kept the frame it had asked not to have. The
 * editor's widget does not have this problem: there, the mount point and the card are one element.
 */
const chrome = ref<string>();
let dispose: (() => void) | undefined;

onMounted(async () => {
    if (!props.render || !host.value) {
        return;
    }
    try {
        // `readonly` because *this* renderer is the read-only one: rendered markdown is a reading
        // surface, and a container mounted inside it is being read too. The editor's widget passes
        // no such flag, which is what keeps a table editable in place in a document (§7.1).
        dispose = await props.render(props.containerId, host.value, { mode: "embed", readonly: true });
        chrome.value = host.value.dataset.noteEmbedChrome;
    } catch {
        failed.value = true;
    }
});

onBeforeUnmount(() => dispose?.());
</script>

<template>
    <div class="note-embed" :data-note-embed="containerId" :data-note-embed-chrome="chrome">
        <div v-if="render && !failed" ref="host" class="note-embed-host"></div>
        <span v-else-if="failed" class="note-embed-failed">This container could not be loaded.</span>
        <span v-else class="note-embed-unmounted">{{ label ?? "Embedded container" }}</span>
    </div>
</template>
