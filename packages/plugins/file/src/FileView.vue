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

/** Unknown until the blob row has been fetched. Treated as unsafe meanwhile: the flag fails closed. */
const unsafe = computed(() => blob.value === undefined || blob.value.safety === "unsafe");
const previewable = computed(() => !unsafe.value || revealed.value);

/**
 * Downloading is a click, not an `href`.
 *
 * The platform's content route answers a 302 to a presigned URL, but it authenticates by bearer token
 * and a navigation sends no headers — so an anchor pointed at it would 401. The presigned URL can be
 * asked for instead, and then it is better fetched at the moment of the click than held in the DOM:
 * it lasts minutes, and a tab left open overnight would otherwise carry a dead link.
 */
async function download(): Promise<void> {
    const current = config.value;
    if (!current) {
        return;
    }
    try {
        const url = await props.ctx.blobs.link(current.blobId, props.ctx.containerId, { download: true });
        // The signature carries `Content-Disposition: attachment`, so this downloads rather than
        // navigating away from the shell.
        window.location.assign(url);
    } catch (error) {
        failure.value = error instanceof Error ? error.message : "This file could not be downloaded.";
    }
}

/**
 * Images are read through the plugin API and shown from an object URL, rather than pointing an
 * `<img>` at a presigned URL directly.
 *
 * Both would work. This one fails *closed*: the fetch goes through the platform, so a permission
 * revoked five minutes ago stops the next render, whereas a signature issued before the revocation
 * keeps serving bytes until it lapses. The cost is that the image is held in memory, which for the
 * kind of file a person embeds in a page is the right trade.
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
                <button type="button" class="note-file-action" data-testid="file-download" @click="download">
                    Download
                </button>
            </header>

            <p v-if="failure" class="note-file-error" data-testid="file-error">{{ failure }}</p>

            <!--
                The unsafe gate. `blob` being unread also lands here, which is intentional: the flag is
                the reason this component exists, and defaulting to "show it" while the answer is still
                in flight would defeat it on exactly the slow connection where it matters.
            -->
            <div v-else-if="!previewable" class="note-file-unsafe" data-testid="file-unsafe-warning">
                <p class="note-file-unsafe-title">This file has not been marked safe</p>
                <p class="note-file-message">
                    It arrived from somewhere nobody has vouched for. It claims to be
                    {{ config.contentType }}, {{ formatSize(config.size) }}.
                </p>
                <div class="note-file-unsafe-actions">
                    <button type="button" data-testid="file-reveal" @click="revealed = true">Show it anyway</button>
                    <button type="button" data-testid="file-unsafe-download" @click="download">Download</button>
                </div>
            </div>

            <div v-else class="note-file-viewer" data-testid="file-viewer">
                <img
                    v-if="kind === 'image'"
                    class="note-file-image"
                    :src="imageUrl"
                    :alt="config.filename"
                    data-testid="file-image"
                />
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
                    <button type="button" class="note-file-action" data-testid="file-card-download" @click="download">
                        Download
                    </button>
                </div>
            </div>
        </template>
    </div>
</template>
