<script setup lang="ts">
import FileDropZone from "./FileDropZone.vue";
import { formatSize, isImage, isPdf, readFileConfig, type FileConfig } from "./config";
import { objectUrlForBlob } from "./image";
import { attachFile } from "./upload";
import type { ContainerContext } from "@note/plugin-api";
import type { Blob as BlobRecord } from "@note/protocol";
import { computed, defineAsyncComponent, onBeforeUnmount, ref, shallowRef, watch } from "vue";

/**
 * pdf.js is by far the largest thing this bundle contains, and most file containers are not PDFs, so
 * it is behind a dynamic import: Rollup emits it as a sibling chunk referenced relatively, which the
 * platform's asset proxy resolves like any other asset in `/assets/*`.
 */
const PdfViewer = defineAsyncComponent(() => import("./PdfViewer.vue"));

/**
 * The file container in all three render modes (§5, §7.2).
 *
 * `full` is the viewer — an `<img>`, a rendered PDF, or a typed card with a download for everything
 * else — and, before anything has been uploaded, a drop zone. `embed` is the same preview with no
 * chrome, sized by whatever is hosting it. `sidebar` is one line.
 *
 * The safe/unsafe flag (§3.4) gates all of it: an `unsafe` blob is never previewed on its own, in any
 * mode. The user is told what the file claims to be and has to ask for it, which is the whole point —
 * a mail attachment that renders itself the moment a message is opened is the thing the flag exists to
 * prevent.
 */
const props = defineProps<{ ctx: ContainerContext }>();

/**
 * The config the container will have once the server has echoed our update back over the socket. Held
 * locally so the viewer appears the instant an upload finishes rather than a round trip later.
 */
const attached = ref<FileConfig>();
const config = computed(() => attached.value ?? readFileConfig(props.ctx.container.value));

const blob = shallowRef<BlobRecord>();
const bytes = shallowRef<ArrayBuffer>();
const failure = ref<string>();
const revealed = ref(false);

const uploading = ref(false);
const progress = ref<number>();
const uploadFailure = ref<string>();

const kind = computed<"image" | "pdf" | "other">(() => {
    const type = config.value?.contentType ?? "";
    return isImage(type) ? "image" : isPdf(type) ? "pdf" : "other";
});

/**
 * Three answers, not two, and that is the whole of what this component got wrong.
 *
 * The safety flag lives on the blob row, which is a fetch away, so for the first moment of every file
 * on screen the answer is **unknown**. Folding that into `unsafe` did fail closed, which was the
 * point — and it also put "This file has not been marked safe" in front of every safe picture in the
 * product for a few hundred milliseconds, then took it away again. A reader saw a warning about their
 * own wiki's diagram, and the diagram, and a broken-image icon in between.
 *
 * Unknown now shows *nothing* — a box the size the picture will be. It is still closed: `previewable`
 * needs the row to have arrived and to say safe.
 */
const pending = computed(() => blob.value === undefined && failure.value === undefined);
const unsafe = computed(() => blob.value?.safety === "unsafe");
const previewable = computed(() => (blob.value !== undefined && !unsafe.value) || revealed.value);

/**
 * The shape of the space a picture is going to take, so the page does not jump when it arrives.
 *
 * `aspect-ratio` with the picture's own width and height when the config has them — an upload
 * measures itself and the wiki mirror carries MediaWiki's numbers over — and a modest box when it
 * does not, which is the honest answer to "something is coming and I do not know how tall".
 */
const frame = computed(() => {
    const current = config.value;
    if (current?.width && current.height) {
        return { aspectRatio: `${current.width} / ${current.height}`, maxWidth: `${current.width}px` };
    }
    return { minHeight: "6rem" };
});

/**
 * Downloading is an ordinary link again (ADR 0007): the bytes come from the platform's own origin, and
 * a browser sends the media cookie with a navigation, so the file streams to disk without this
 * component ever holding it.
 */
const downloadUrl = computed(() =>
    config.value ? props.ctx.blobs.contentUrl(config.value.blobId, props.ctx.containerId, { download: true }) : ""
);

/**
 * Images are read through the plugin API and shown from an object URL rather than pointed at that
 * same origin directly.
 *
 * Both would work now. This one fails *closed*: the fetch carries the session's bearer token and is
 * re-authorised on every render, where a cookie-authenticated `<img>` would keep painting until the
 * cookie's own expiry. The cost is one copy of the image in memory, which for something a person
 * embedded in a page is the right trade — and it is also the only path that works inside the render
 * service's browser, which has a render token and no cookie at all.
 */
const objectUrl = ref<string>();
const imageUrl = computed(() => objectUrl.value ?? "");

function releaseObjectUrl(): void {
    if (objectUrl.value) {
        URL.revokeObjectURL(objectUrl.value);
        objectUrl.value = undefined;
    }
}

async function showImage(): Promise<void> {
    const current = config.value;
    if (!current || objectUrl.value) {
        return;
    }
    try {
        objectUrl.value = await objectUrlForBlob(props.ctx, current.blobId, current.contentType);
    } catch (error) {
        failure.value = error instanceof Error ? error.message : "This image could not be displayed.";
    }
}

onBeforeUnmount(releaseObjectUrl);

// The blob row carries the safety flag and the status, neither of which is in the container's config
// — they belong to the bytes, which several containers may share.
watch(
    () => config.value?.blobId,
    async (blobId) => {
        blob.value = undefined;
        bytes.value = undefined;
        revealed.value = false;
        failure.value = undefined;
        releaseObjectUrl();
        if (!blobId) {
            return;
        }
        try {
            blob.value = await props.ctx.blobs.get(blobId, props.ctx.containerId);
        } catch (error) {
            failure.value = error instanceof Error ? error.message : "This file could not be read.";
            props.ctx.log.warn("could not read the blob behind a file container", { blobId });
        }
    },
    { immediate: true }
);

/**
 * An image and a PDF are fetched the same way and under the same condition: only once the file is
 * allowed to be previewed, so an unsafe file's bytes are not pulled down until somebody asks for them.
 */
watch(
    [previewable, kind, () => config.value?.blobId],
    async ([allowed, currentKind]) => {
        if (allowed && currentKind === "image") {
            await showImage();
        }
    },
    { immediate: true }
);

/** A PDF needs the bytes rather than a URL, because the renderer parses them. */
watch(
    [previewable, kind, () => config.value?.blobId],
    async ([allowed, currentKind, blobId]) => {
        if (!allowed || currentKind !== "pdf" || !blobId || bytes.value) {
            return;
        }
        try {
            bytes.value = await props.ctx.blobs.bytes(blobId, props.ctx.containerId);
        } catch (error) {
            failure.value = error instanceof Error ? error.message : "This PDF could not be downloaded.";
        }
    },
    { immediate: true }
);

async function upload(file: File): Promise<void> {
    uploading.value = true;
    uploadFailure.value = undefined;
    progress.value = 0;
    try {
        attached.value = await attachFile(
            { blobs: props.ctx.blobs, containers: props.ctx.containers, containerId: props.ctx.containerId },
            file,
            ({ loaded, total }) => {
                progress.value = total > 0 ? loaded / total : undefined;
            }
        );
    } catch (error) {
        uploadFailure.value = error instanceof Error ? error.message : "The upload failed.";
        props.ctx.log.error("upload failed", { containerId: props.ctx.containerId });
    } finally {
        uploading.value = false;
        progress.value = undefined;
    }
}
</script>

<template>
    <div class="note-file" :data-mode="ctx.mode" :data-kind="kind" data-testid="file-view">
        <!-- One line, for the tree. Everything else is deliberately absent: the sidebar is a map. -->
        <template v-if="ctx.mode === 'sidebar'">
            <span class="note-file-row" data-testid="file-row">
                <span class="note-file-row-name">{{ config?.filename ?? ctx.container.value.title }}</span>
                <span v-if="config" class="note-file-row-meta">{{ formatSize(config.size) }}</span>
            </span>
        </template>

        <template v-else-if="!config">
            <FileDropZone
                v-if="ctx.mode === 'full' && ctx.permission.value !== 'view'"
                :busy="uploading"
                :progress="progress"
                :failure="uploadFailure"
                @pick="upload"
            />
            <p v-else class="note-file-message" data-testid="file-empty">No file has been uploaded yet.</p>
        </template>

        <template v-else>
            <header v-if="ctx.mode === 'full'" class="note-file-header">
                <span class="note-file-name">{{ config.filename }}</span>
                <span class="note-file-meta">{{ formatSize(config.size) }} · {{ config.contentType }}</span>
                <a class="note-file-action" :href="downloadUrl" :download="config.filename" data-testid="file-download">
                    Download
                </a>
            </header>

            <p v-if="failure" class="note-file-error" data-testid="file-error">{{ failure }}</p>

            <!--
                Nothing is known yet. Not the unsafe panel — that is an answer, and there isn't one —
                and not a preview either, because the gate below is what decides that.
            -->
            <div
                v-else-if="pending"
                class="note-file-pending"
                :style="frame"
                aria-busy="true"
                data-testid="file-pending"
            ></div>

            <!--
                The unsafe gate. Reached once the blob row has actually said so: a file nobody has
                vouched for is described rather than rendered, which is the reason this view exists.
            -->
            <div v-else-if="!previewable" class="note-file-unsafe" data-testid="file-unsafe-warning">
                <p class="note-file-unsafe-title">This file has not been marked safe</p>
                <p class="note-file-message">
                    It arrived from somewhere nobody has vouched for. It claims to be
                    {{ config.contentType }}, {{ formatSize(config.size) }}.
                </p>
                <div class="note-file-unsafe-actions">
                    <button type="button" data-testid="file-reveal" @click="revealed = true">Show it anyway</button>
                    <a :href="downloadUrl" :download="config.filename" data-testid="file-unsafe-download">Download</a>
                </div>
            </div>

            <div v-else class="note-file-viewer" data-testid="file-viewer">
                <img
                    v-if="kind === 'image' && imageUrl"
                    class="note-file-image"
                    :src="imageUrl"
                    :alt="config.filename"
                    :width="config.width"
                    :height="config.height"
                    data-testid="file-image"
                />
                <!--
                    An `<img>` with no `src` is not an empty box, it is a broken-image icon and the
                    alt text beside it — which for a file container is its own filename, so it read
                    as a picture that had failed rather than one on its way.
                -->
                <div
                    v-else-if="kind === 'image'"
                    class="note-file-pending"
                    :style="frame"
                    aria-busy="true"
                    data-testid="file-pending"
                ></div>
                <PdfViewer
                    v-else-if="kind === 'pdf' && bytes"
                    :bytes="bytes"
                    :preview="ctx.mode !== 'full'"
                    @failed="failure = $event"
                />
                <p v-else-if="kind === 'pdf'" class="note-file-message">Loading…</p>
                <div v-else class="note-file-card" data-testid="file-card">
                    <p class="note-file-name">{{ config.filename }}</p>
                    <p class="note-file-meta">{{ formatSize(config.size) }} · {{ config.contentType }}</p>
                    <a
                        class="note-file-action"
                        :href="downloadUrl"
                        :download="config.filename"
                        data-testid="file-card-download"
                    >
                        Download
                    </a>
                </div>
            </div>
        </template>
    </div>
</template>
