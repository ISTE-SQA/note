<script setup lang="ts">
import { formatSize, isImage, isPdf, isVideo, readFileConfig } from "../lib/config";
import { objectUrlForBlob } from "../lib/image";
import type { ContainerContext } from "@note/plugin-api";
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";

/** The same lazily-loaded renderer the interactive view uses; see `FileView.vue`. */
const PdfViewer = defineAsyncComponent(() => import("../components/PdfViewer.vue"));

/**
 * The exportable projection (§5, D13): what the render service loads to turn a file container into a
 * PDF, an SVG or a PNG.
 *
 * Static by construction — no toolbar, no page navigation, no upload affordance — because the render
 * service drives a headless browser and screenshots the result. `data-export-ready` is the signal it
 * waits for instead of a timeout, so it is set only once the image has decoded or the first page has
 * been painted; setting it on mount would race the very thing being exported.
 *
 * The safe/unsafe flag is deliberately *not* consulted here. Exporting is something a user asked for
 * explicitly about a container they can already open, and a render service that produced a warning
 * card instead of the file would be answering a question nobody asked.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const config = computed(() => readFileConfig(props.ctx.container.value));
const kind = computed<"image" | "video" | "pdf" | "other">(() => {
    const type = config.value?.contentType ?? "";
    if (isImage(type)) {
        return "image";
    }
    if (isVideo(type, config.value?.filename)) {
        return "video";
    }
    return isPdf(type) ? "pdf" : "other";
});

const bytes = shallowRef<ArrayBuffer>();
const ready = ref(false);

/**
 * The image, read through the plugin API and shown from an object URL. The render service's browser
 * has no more of a credential to put on an `<img>` than a tab does — its render token is a bearer —
 * so this is not an optimisation, it is the only path that works there.
 */
const objectUrl = ref<string>();
const imageUrl = computed(() => objectUrl.value ?? "");

onBeforeUnmount(() => {
    if (objectUrl.value) {
        URL.revokeObjectURL(objectUrl.value);
    }
});

/**
 * A video exports as its still, when it has one: a print or a picture of a film is a frame of it, and
 * the render service's browser has no cookie for a player to fetch the film with anyway. Without a
 * still it is the card, like any file there is nothing to draw of.
 */
const posterBlobId = computed(() => (kind.value === "video" ? config.value?.posterBlobId : undefined));

onMounted(async () => {
    const current = config.value;
    if (!current || kind.value === "other" || (kind.value === "video" && !posterBlobId.value)) {
        // Nothing to wait for: the card below is the whole export.
        ready.value = true;
        return;
    }
    if (kind.value === "image" || kind.value === "video") {
        try {
            objectUrl.value = posterBlobId.value
                ? await objectUrlForBlob(props.ctx, posterBlobId.value, "image/jpeg")
                : await objectUrlForBlob(props.ctx, current.blobId, current.contentType);
        } catch (error) {
            props.ctx.log.warn("could not read an image for export", { containerId: props.ctx.containerId });
            // Released either way: a render that waits out its own timeout reports a hang, when what
            // actually happened is an empty page it could have said so about immediately.
            ready.value = true;
            throw error;
        }
        return;
    }
    try {
        bytes.value = await props.ctx.blobs.bytes(current.blobId, props.ctx.containerId);
    } catch (error) {
        props.ctx.log.warn("could not read a PDF for export", { containerId: props.ctx.containerId });
        // A failed fetch still has to release the render service, or it waits out its own timeout and
        // reports a hang instead of the empty page it actually got.
        ready.value = true;
        throw error;
    }
});
</script>

<template>
    <!-- The render service waits for this attribute rather than for a timeout. -->
    <div class="p-6" :data-export-ready="ready" data-testid="file-export">
        <template v-if="!config">
            <p class="text-[0.875rem] text-muted-foreground">No file has been uploaded yet.</p>
        </template>
        <img
            v-else-if="kind === 'image' || (kind === 'video' && posterBlobId)"
            class="mx-auto block max-w-full rounded-lg object-contain"
            :src="imageUrl"
            :alt="config.filename"
            @load="ready = true"
        />
        <PdfViewer
            v-else-if="kind === 'pdf' && bytes"
            :bytes="bytes"
            preview
            @ready="ready = true"
            @failed="ready = true"
        />
        <div v-else-if="kind === 'pdf'" class="flex flex-col items-start gap-2 rounded-lg border border-border p-5">
            <p class="font-semibold [overflow-wrap:anywhere]">{{ config.filename }}</p>
        </div>
        <div v-else class="flex flex-col items-start gap-2 rounded-lg border border-border p-5">
            <p class="font-semibold [overflow-wrap:anywhere]">{{ config.filename }}</p>
            <p class="text-[0.8125rem] text-muted-foreground">
                {{ formatSize(config.size) }} · {{ config.contentType }}
            </p>
        </div>
    </div>
</template>
