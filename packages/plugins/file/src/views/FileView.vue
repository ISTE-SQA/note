<script setup lang="ts">
import { Download } from "@lucide/vue";
import { Button } from "@note/ui/button";
import { ImageMenu } from "@note/ui/image-menu";
import FileDropZone from "../components/FileDropZone.vue";
import { formatSize, isImage, isPdf, isVideo, officeFormat, readFileConfig, type FileConfig } from "../lib/config";
import { drawsUnvouched, videoPreload, type FileKind } from "../lib/gate";
import { objectUrlForBlob } from "../lib/image";
import { decodeText, TEXT_FETCH_BYTES, textFormat, type DecodedText } from "../lib/text";
import { attachFile } from "../lib/upload";
import { offlineFailure, type ContainerContext, type OfflineFailure } from "@note/plugin-api";
import type { Blob as BlobRecord } from "@note/protocol";
import { computed, defineAsyncComponent, onBeforeUnmount, ref, shallowRef, watch } from "vue";

/**
 * pdf.js is by far the largest thing this bundle contains, and most file containers are not PDFs, so
 * it is behind a dynamic import: Rollup emits it as a sibling chunk referenced relatively, which the
 * platform's asset proxy resolves like any other asset in `/assets/*`.
 */
const PdfViewer = defineAsyncComponent(() => import("../components/PdfViewer.vue"));
/** The same, for the Office viewer's frame and the three bundles behind it (ADR 0225). */
const OfficeViewer = defineAsyncComponent(() => import("../components/OfficeViewer.vue"));
/** And for text, whose viewer carries the markdown parser and, behind it, the grammars. */
const TextViewer = defineAsyncComponent(() => import("../components/TextViewer.vue"));

/**
 * The file container in all three render modes (§5, §7.2).
 *
 * `full` is the viewer — an `<img>`, a `<video>`, a rendered PDF, or a typed card with a download for
 * everything else — and, before anything has been uploaded, a drop zone. `embed` is the same preview
 * with no chrome, sized by whatever is hosting it. `sidebar` is one line.
 *
 * The safe/unsafe flag (§3.4) gates the rendering of anything nobody has vouched for — wherever it
 * appears *without having been asked for*. A mail attachment that renders itself the moment a message
 * is opened is the thing the flag exists to prevent, and embedded, quoted or listed, an unsafe file is
 * still described rather than drawn. A picture opened in its own pane is an exception, because
 * opening it is the asking, and a video anywhere is the other, because its play button is; see
 * `previewable`.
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
/**
 * Set when the failure above is the app answering with no server, rather than something broken.
 *
 * The two deserve different pictures. A file that has not been copied to this machine yet is a state
 * this product is *designed* to have — the copy is still running, or this is one it did not take —
 * and drawing it in destructive red beside "Request failed with 503" made the ordinary offline case
 * look like data loss. `waiting` says whether it is worth coming back.
 */
const offline = ref<OfflineFailure>();
const revealed = ref(false);

const uploading = ref(false);
const progress = ref<number>();
const uploadFailure = ref<string>();

const kind = computed<FileKind>(() => {
    const type = config.value?.contentType ?? "";
    if (isImage(type)) {
        return "image";
    }
    // Before video: a browser types a `.ts` file as `video/mp2t`.
    if (text.value) {
        return "text";
    }
    if (isVideo(type, config.value?.filename)) {
        return "video";
    }
    return isPdf(type) ? "pdf" : office.value ? "office" : "other";
});

/**
 * The Office format, when the file is one and this is a view that draws it.
 *
 * **In a pane of its own only.** An Office preview is a frame with a renderer in it (ADR 0225) and a
 * page of height to fill, which an embed in a document or a card on a message does not have; those
 * keep the card with the download, as they always did.
 */
const office = computed(() =>
    props.ctx.mode === "full" && config.value
        ? officeFormat(config.value.contentType, config.value.filename)
        : undefined
);

/**
 * How a text file is drawn, when it is one and this is a view that draws it — in a pane of its own
 * only, like an Office file: a file of source has no size an embed in a page could sensibly give it,
 * and a card on a message is not the place to read a log. Those keep the card with the download.
 */
const text = computed(() =>
    props.ctx.mode === "full" && config.value ? textFormat(config.value.contentType, config.value.filename) : undefined
);
/**
 * The text itself, cut to what is shown. `undefined` while it is on its way, and `null` once it
 * turned out not to be text after all (a NUL in it) or too large to fetch — both of which are the
 * card with the download.
 */
const decoded = shallowRef<DecodedText | null>();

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

/**
 * Opening a picture *is* asking for it, and so is pressing a video's play button.
 *
 * The flag exists to stop a mail attachment from rendering itself the moment a message is opened, and
 * that is what it still does: embedded, quoted, listed in a folder, an unsafe file is described rather
 * than drawn. But a file container the reader has navigated to, on its own, in a pane of its own, has
 * already been asked for — and a video, embedded or not, reads nothing until it is asked for
 * (`videoPreload`). See `drawsUnvouched` for both, and for why a PDF still waits.
 */
const askedFor = computed(() => drawsUnvouched(kind.value, props.ctx.mode));

/**
 * The picture, at the size of the window.
 *
 * Only from a thumbnail — an embed in a document, a preview in the sidebar, an attachment on a chat
 * message. In `full` mode the pane is already the viewer.
 */
function showPicture(): void {
    if (!imageUrl.value) {
        return;
    }
    const filename = config.value?.filename;
    props.ctx.ui.previewImage({
        src: imageUrl.value,
        alt: filename,
        caption: filename,
        containerId: props.ctx.containerId
    });
}
const previewable = computed(
    () => (blob.value !== undefined && !unsafe.value) || revealed.value || (blob.value !== undefined && askedFor.value)
);

/**
 * The shape of the space a picture is going to take, so the page does not jump when it arrives.
 *
 * `aspect-ratio` with the picture's own width and height when the config has them — an upload
 * measures itself and the wiki mirror carries MediaWiki's numbers over — and a modest box when it
 * does not, which is the honest answer to "something is coming and I do not know how tall".
 *
 * **The width is the picture's own, in pixels, and not `100%`** (ADR 0227). Embedded in a page a
 * picture's card is as wide as what it holds (`embedSize: "natural"`, `fit-content`), and a box that
 * asks for 100% of a box that asks for the width of its contents is a box of no width at all — so
 * the space held open for a picture on its way was 0 by 0, and the card was a hairline until the
 * bytes came. The picture's own width, capped at what it is offered, is exactly what the `<img>`
 * takes once it is there; the width a person chose on the card wins, as it does for the picture.
 */
const frame = computed(() => {
    const current = config.value;
    if (current?.width && current.height) {
        return {
            aspectRatio: `${current.width} / ${current.height}`,
            width: `${current.width}px`,
            maxWidth: "100%",
            ...sizedTo(current.width)
        };
    }
    return { width: "100%", minHeight: "6rem" };
});

/**
 * Downloading is an ordinary link again (ADR 0005): the bytes come from the platform's own origin, and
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

/**
 * "I have looked at this and it is fine", which is what the flag has always been waiting for (§7.2).
 * It travels with the *bytes*, so vouching for a picture here clears it everywhere those exact bytes
 * appear — which is the intended meaning, and why it takes `edit` on this container.
 */
const canVouch = computed(() => props.ctx.mode === "full" && props.ctx.permission.value !== "view");

async function markSafe(): Promise<void> {
    const current = config.value;
    if (!current) {
        return;
    }
    try {
        blob.value = await props.ctx.blobs.setSafety(current.blobId, props.ctx.containerId, "safe");
    } catch (error) {
        props.ctx.ui.toast(error instanceof Error ? error.message : "That did not go through", { kind: "error" });
    }
}

/**
 * Somebody vouched for these bytes somewhere else in the window.
 *
 * The row below is fetched once per blob and nothing on the sync channel would ever change it again —
 * the flag belongs to the bytes, not to a container — so this view held whatever the answer was when
 * it mounted. Which is one view too few, because the same file is on screen in more than one place at
 * a time: marking a picture safe in its own pane, or through the ⋯ menu on its card, left the *card*
 * still showing "this file has not been marked safe", and the only way to find out otherwise was to
 * close the document and open it again.
 *
 * Matched on the blob and not on the container, exactly as the flag itself is: two containers sharing
 * one upload are one judgement, and both of them should stop asking at the same moment.
 */
props.ctx.onDispose(
    props.ctx.events.on("blob.safetyChanged", ({ blobId, safety }) => {
        const current = blob.value;
        if (current && current.id === blobId && current.safety !== safety) {
            // A new object rather than a mutation: `blob` is a `shallowRef`, which is what makes the
            // fetch below cheap, and a field written in place would change nothing on screen.
            blob.value = { ...current, safety };
        }
    })
);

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

/**
 * **A video streams from the platform's own URL**, unlike a picture, and that is a decision.
 *
 * A picture is read whole through the plugin API (`objectUrl` above) so that a revoked permission
 * stops the next render. A video read that way would be its every byte in this tab's memory before
 * its first frame, for a file that may be hundreds of megabytes and is mostly watched for ten seconds.
 * The player instead asks the platform for the parts it needs (`Range`, ADR 0005) and seeks by asking
 * for more — which the media cookie authenticates in a browser, and the desktop and Android origins
 * answer with the bearer they hold. The permission is still the platform's to check on every one of
 * those requests.
 *
 * The still in front of it is a picture, so it is read the picture's way.
 */
const videoUrl = computed(() =>
    config.value && kind.value === "video" ? props.ctx.blobs.contentUrl(config.value.blobId, props.ctx.containerId) : ""
);
const posterUrl = ref<string>();
/**
 * `none` for a video nobody has vouched for, embedded: it is drawn without the gate (`drawsUnvouched`)
 * on the understanding that its play button is the asking, so nothing of it — not the header, not the
 * first frame, not its still — is read before that button is pressed.
 */
const preload = computed(() => videoPreload(!unsafe.value || revealed.value, props.ctx.mode));
/**
 * Set when the player gives up on the file: a codec this browser does not have (HEVC from a phone, in
 * a browser without it), or bytes it cannot reach. The card with the download is then the honest
 * picture, as it is for every file this view cannot draw.
 */
const videoFailed = ref(false);

function releasePoster(): void {
    if (posterUrl.value) {
        URL.revokeObjectURL(posterUrl.value);
        posterUrl.value = undefined;
    }
}

async function showPoster(): Promise<void> {
    const posterBlobId = config.value?.posterBlobId;
    if (!posterBlobId || posterUrl.value) {
        return;
    }
    try {
        posterUrl.value = await objectUrlForBlob(props.ctx, posterBlobId, "image/jpeg");
    } catch {
        // A video without its still is still a video: the player draws its own first frame.
        props.ctx.log.debug("could not read a video's poster", { containerId: props.ctx.containerId });
    }
}

onBeforeUnmount(releaseObjectUrl);
onBeforeUnmount(releasePoster);

// The blob row carries the safety flag and the status, neither of which is in the container's config
// — they belong to the bytes, which several containers may share.
watch(
    () => config.value?.blobId,
    async (blobId) => {
        blob.value = undefined;
        bytes.value = undefined;
        decoded.value = undefined;
        revealed.value = false;
        failure.value = undefined;
        offline.value = undefined;
        videoFailed.value = false;
        releaseObjectUrl();
        releasePoster();
        if (!blobId) {
            return;
        }
        try {
            blob.value = await props.ctx.blobs.get(blobId, props.ctx.containerId);
        } catch (error) {
            /*
             * **This row, not the bytes, is what a file offline used to fail on.** It carries the
             * safety flag, `previewable` waits for it, and the desktop app could not answer it from
             * the copy — so a PDF whose bytes had been copied in full showed "Request failed with
             * 503" and never asked for them. The route answers from rows now; this stays because the
             * row can still be genuinely absent, and when it is, the reason is worth reading.
             */
            offline.value = offlineFailure(error);
            failure.value =
                offline.value?.message ?? (error instanceof Error ? error.message : "This file could not be read.");
            props.ctx.log.warn("could not read the blob behind a file container", { blobId });
        }
    },
    { immediate: true }
);

/**
 * **A file another machine is still delivering** (ADR 0227), asked for again when it lands.
 *
 * The desktop and Android apps take a picture at once and send its bytes afterwards, and the
 * container naming it reaches everybody else first — so this view, in a browser beside that app, can
 * be drawn for a blob the platform does not hold yet, and its row answers 404. The platform moves the
 * container on when the bytes arrive (`BlobService.receiveUpload` touches it), which is the moment
 * there is something to ask again; nothing else would, because the blob id itself never changes.
 */
watch(
    () => props.ctx.container.value.updatedAt,
    async () => {
        const blobId = config.value?.blobId;
        if (!blobId || blob.value !== undefined || failure.value === undefined || offline.value !== undefined) {
            return;
        }
        try {
            const row = await props.ctx.blobs.get(blobId, props.ctx.containerId);
            if (config.value?.blobId === blobId) {
                failure.value = undefined;
                blob.value = row;
            }
        } catch {
            // Still not there; the next move of the container asks again.
        }
    }
);

/**
 * An image and a PDF are fetched the same way and under the same condition: only once the file is
 * allowed to be previewed, so an unsafe file's bytes are not pulled down until somebody asks for them.
 */
watch(
    [previewable, kind, () => config.value?.blobId, preload],
    async ([allowed, currentKind]) => {
        if (allowed && currentKind === "image") {
            await showImage();
        } else if (allowed && currentKind === "video" && preload.value !== "none") {
            await showPoster();
        }
    },
    { immediate: true }
);

/**
 * A PDF needs the bytes rather than a URL, because the renderer parses them. An Office file too, and
 * behind the same gate: opening one is running a document format's interpreter over the bytes, so a
 * file nobody has vouched for waits to be asked, exactly as a PDF does.
 */
watch(
    [previewable, kind, () => config.value?.blobId],
    async ([allowed, currentKind, blobId]) => {
        if (!allowed || (currentKind !== "pdf" && currentKind !== "office") || !blobId || bytes.value) {
            return;
        }
        try {
            bytes.value = await props.ctx.blobs.bytes(blobId, props.ctx.containerId);
        } catch (error) {
            offline.value = offlineFailure(error);
            failure.value =
                offline.value?.message ??
                (error instanceof Error ? error.message : "This PDF could not be downloaded.");
        }
    },
    { immediate: true }
);

/**
 * A text file is read through the same door as a PDF — `ctx.blobs.bytes`, which the desktop and
 * Android apps answer from their copy offline — and decoded here, cut to what is shown.
 *
 * Not at all past `TEXT_FETCH_BYTES`: the read is whole, so a log of hundreds of megabytes would be
 * that much in this tab for a preview of its first lines. That one is the card, with its download.
 */
watch(
    [previewable, kind, () => config.value?.blobId],
    async ([allowed, currentKind, blobId]) => {
        if (!allowed || currentKind !== "text" || !blobId || decoded.value !== undefined) {
            return;
        }
        if ((config.value?.size ?? 0) > TEXT_FETCH_BYTES) {
            decoded.value = null;
            return;
        }
        try {
            const buffer = await props.ctx.blobs.bytes(blobId, props.ctx.containerId);
            if (config.value?.blobId === blobId) {
                decoded.value = decodeText(buffer) ?? null;
            }
        } catch (error) {
            offline.value = offlineFailure(error);
            failure.value =
                offline.value?.message ??
                (error instanceof Error ? error.message : "This file could not be downloaded.");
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

// --- the chrome ---------------------------------------------------------------------------------

/**
 * Embedded and sidebar renderings are sized by their host and must not claim a viewport's height; a
 * file in a tab of its own is a page and takes a page's inset. Branched here rather than written as
 * two competing sets of utilities, because which padding wins would then be decided by the order
 * Tailwind emits them in.
 */
/**
 * On a phone the file is the screen: no margin round it and one short line above it (the header's
 * `data-phone` classes), because a name, a size, a content type and a button on two lines with a
 * page's padding round them cost a presentation a sixth of the screen before its first slide.
 */
const box =
    props.ctx.mode === "embed" || props.ctx.mode === "sidebar"
        ? "h-auto gap-2"
        : "h-full gap-3 px-6 py-4 [:host([data-phone])_&]:gap-0 [:host([data-phone])_&]:p-0";

/**
 * Whether the picture rounds its own corners.
 *
 * Only in `full` mode, where it is a picture lying on a pane and the rounding is its own edge. An
 * **embed** is drawn edge to edge inside a card the host already rounded and clipped
 * (`.cm-note-embed` in `editor-document/style.css`), and that card carries a caption strip above the
 * picture — so a second radius underneath the strip cut two notches out of the top corners with the
 * card's background showing through them, while the bottom corners were rounded twice at slightly
 * different radii. The frame belongs to whoever drew it; the preview fills it.
 */
const rounded = props.ctx.mode === "full" ? "rounded-lg" : "";

/**
 * **The width the host gave this picture**, when it gave it one.
 *
 * A picture embedded in a page draws at its own width — that is what the type asks for by answering
 * `embedSize: "natural"` for one (`index.ts`), and it is right until somebody takes hold of the
 * handle on its edge. What that handle writes is a width on the **card**, outside this shadow root,
 * so without this the card grew and the picture stayed exactly where it was: a resize that only ever
 * made the box bigger, and a handle standing a hand's width from the thing it appeared to belong to.
 *
 * `--note-embed-inline-size` is how the host hands the width over (`embed-resize.ts`'s `showWidth`).
 * A custom property because it is the one thing that crosses a shadow boundary, and `auto` — its own
 * fallback, and what the host writes when a chosen width is cleared — is the picture's own size.
 *
 * Only where there is a host with an opinion. In `full` mode the pane is the viewer and the picture
 * fits it; in `sidebar` mode there is no picture at all.
 *
 * **When the config knows the picture's width, that width is said in pixels** (ADR 0227), and the
 * chosen width is a floor over it instead: `min(100%, var(…))` is `100%` when the host gave a width
 * and invalid — so no floor at all — when it wrote `auto`. Left to `auto`, an `<img>` has no width
 * until its bytes are decoded, so the picture was a box of nothing for the frames between its element
 * and its pixels, and the card around it collapsed for exactly that long.
 */
function sizedTo(width: number | undefined): Record<string, string> | undefined {
    if (props.ctx.mode !== "embed") {
        return undefined;
    }
    if (!width) {
        return { inlineSize: "var(--note-embed-inline-size, auto)" };
    }
    return { width: `${width}px`, maxWidth: "100%", minWidth: "min(100%, var(--note-embed-inline-size, 0px))" };
}
const given = computed(() => sizedTo(config.value?.width));

/** "Download", "Open", "Show anyway" — a link that is a control, so it is drawn as one. */
const action =
    "inline-flex items-center rounded-lg border border-border px-3 py-1 text-[0.8125rem] text-inherit no-underline hover:bg-accent";
</script>

<template>
    <div
        class="note-file flex min-h-0 flex-col text-[0.9rem] text-foreground"
        :class="box"
        :data-mode="ctx.mode"
        :data-kind="kind"
        data-testid="file-view"
    >
        <!-- One line, for the tree. Everything else is deliberately absent: the sidebar is a map. -->
        <template v-if="ctx.mode === 'sidebar'">
            <span class="flex min-w-0 items-baseline gap-2" data-testid="file-row">
                <span class="truncate">{{ config?.filename ?? ctx.container.value.title }}</span>
                <span v-if="config" class="text-[0.75rem] text-muted-foreground">{{ formatSize(config.size) }}</span>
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
            <p v-else class="text-[0.875rem] text-muted-foreground select-none" data-testid="file-empty">
                No file has been uploaded yet.
            </p>
        </template>

        <template v-else>
            <!-- On a phone: one line — the name cut short, the size, and the download as an icon. The
                 content type is a desktop's detail; the name's extension says the same thing. -->
            <header
                v-if="ctx.mode === 'full'"
                class="flex flex-wrap items-baseline gap-3 border-b border-border pb-3 [:host([data-phone])_&]:flex-nowrap [:host([data-phone])_&]:items-center [:host([data-phone])_&]:gap-2 [:host([data-phone])_&]:py-1 [:host([data-phone])_&]:pr-1 [:host([data-phone])_&]:pl-3"
            >
                <span
                    class="font-semibold [overflow-wrap:anywhere] [:host([data-phone])_&]:min-w-0 [:host([data-phone])_&]:truncate [:host([data-phone])_&]:text-[0.875rem]"
                    >{{ config.filename }}</span
                >
                <span class="text-[0.8125rem] text-muted-foreground [:host([data-phone])_&]:shrink-0"
                    >{{ formatSize(config.size)
                    }}<span class="[:host([data-phone])_&]:hidden"> · {{ config.contentType }}</span></span
                >
                <a
                    :class="[action, 'ms-auto [:host([data-phone])_&]:hidden']"
                    :href="downloadUrl"
                    :download="config.filename"
                    data-testid="file-download"
                >
                    Download
                </a>
                <a
                    class="ms-auto hidden size-9 shrink-0 items-center justify-center rounded-lg text-muted-foreground no-underline hover:bg-accent [:host([data-phone])_&]:inline-flex"
                    :href="downloadUrl"
                    :download="config.filename"
                    aria-label="Download"
                    title="Download"
                    data-testid="file-download-icon"
                >
                    <Download class="size-[1.125rem]" aria-hidden="true" />
                </a>
            </header>

            <!--
                Two pictures, because they are two situations. A file the copy has not got is the
                ordinary offline state and reads as one; anything else is a failure and stays red.
            -->
            <div v-if="failure" data-testid="file-error">
                <p :class="offline ? 'text-[0.875rem] text-muted-foreground' : 'text-[0.875rem] text-destructive'">
                    {{ failure }}
                </p>
                <p v-if="offline?.waiting" class="text-[0.8125rem] text-muted-foreground">
                    It arrives when the copy reaches it, or when the server is back.
                </p>
            </div>

            <!--
                Nothing is known yet. Not the unsafe panel — that is an answer, and there isn't one —
                and not a preview either, because the gate below is what decides that.
            -->
            <div
                v-else-if="pending"
                class="mx-auto bg-muted"
                :class="rounded"
                :style="frame"
                aria-busy="true"
                data-testid="file-pending"
            ></div>

            <!--
                The unsafe gate. Reached once the blob row has actually said so: a file nobody has
                vouched for is described rather than rendered, which is the reason this view exists.
            -->
            <div
                v-else-if="!previewable"
                class="flex select-none flex-col gap-2 rounded-lg border border-destructive px-5 py-4"
                data-testid="file-unsafe-warning"
            >
                <p class="font-semibold text-destructive">This file has not been marked safe</p>
                <p class="text-[0.875rem] text-muted-foreground">
                    It arrived from somewhere nobody has vouched for. It claims to be
                    {{ config.contentType }}, {{ formatSize(config.size) }}.
                </p>
                <!-- The download is the same control as everywhere else in this view. Downloading a
                     file nobody has vouched for is what a reader does *instead* of opening it here,
                     so making it look like the lesser of the two buttons had it backwards. -->
                <div class="flex items-center gap-3">
                    <Button
                        variant="outline"
                        size="sm"
                        type="button"
                        data-testid="file-reveal"
                        @click="revealed = true"
                    >
                        Show it anyway
                    </Button>
                    <!-- The durable answer, and until 2026-08-15 the one thing this panel would not
                         let anybody give: vouching lived on the caution strip, which only a picture
                         ever reached. A PDF, a spreadsheet, a zip — everything that waits behind this
                         gate — could be revealed once and never marked, so the gate came back on the
                         next open, for ever. -->
                    <Button
                        v-if="canVouch"
                        variant="outline"
                        size="sm"
                        type="button"
                        data-testid="file-gate-mark-safe"
                        @click="markSafe"
                    >
                        Mark it safe
                    </Button>
                    <a
                        :class="action"
                        :href="downloadUrl"
                        :download="config.filename"
                        data-testid="file-unsafe-download"
                    >
                        Download
                    </a>
                </div>
            </div>

            <!--
                Not a `ScrollArea`, and this is the one place in the plugin where that is a decision
                rather than an oversight: what goes in here is `PdfViewer`, which is a scroller of its
                own, or an image, which is sized to fit. `overflow` is the backstop for a viewer that
                overruns — nesting a component here would put a second bar beside the PDF's.
            -->
            <div v-else class="flex min-h-0 flex-1 flex-col overflow-auto" data-testid="file-viewer">
                <!-- Shown, and said. A picture opened by hand is not hidden behind a click (see
                     `previewable`), but "nobody has vouched for this" is still true and still worth a
                     line — with the one action that changes it.

                     It stays after a reveal, too. Hiding it there read as "that answered it", and it
                     did not: revealing is for this look only, the flag is still unset, and the gate
                     is back the next time anybody opens the file. -->
                <p
                    v-if="unsafe"
                    class="mb-2 flex items-center gap-3 rounded-lg border border-border bg-muted px-[0.6rem] py-[0.35rem] text-[0.8125rem] text-muted-foreground [&_[data-slot=button]]:ms-auto"
                    data-testid="file-caution"
                >
                    <span>This file has not been marked safe.</span>
                    <Button
                        v-if="canVouch"
                        variant="outline"
                        size="sm"
                        type="button"
                        data-testid="file-mark-safe"
                        @click="markSafe"
                    >
                        Mark it safe
                    </Button>
                </p>
                <!--
                    Clicking it opens the shell's viewer — **except in `full` mode**, where this view
                    *is* the picture at the size of the pane and a viewer over it would be one more
                    Escape to press for nothing.
                -->
                <!-- Its own menu in the tab it is open in. A thumbnail in a page keeps its press for the
                     page — select, drag, the card's ⋯ — and opens the viewer, which has the menu too. -->
                <ImageMenu
                    v-if="kind === 'image' && imageUrl"
                    :disabled="ctx.mode !== 'full'"
                    @copied="
                        (ok) =>
                            ctx.ui.toast(ok ? 'Image copied' : 'Could not copy the image', {
                                kind: ok ? 'success' : 'error'
                            })
                    "
                >
                    <img
                        :class="[
                            'mx-auto block h-auto max-h-full max-w-full object-contain',
                            rounded,
                            ctx.mode !== 'full' && 'cursor-zoom-in'
                        ]"
                        :style="given"
                        :src="imageUrl"
                        :alt="config.filename"
                        :width="config.width"
                        :height="config.height"
                        data-testid="file-image"
                        @click="ctx.mode !== 'full' && showPicture()"
                    />
                </ImageMenu>
                <!--
                    An `<img>` with no `src` is not an empty box, it is a broken-image icon and the
                    alt text beside it — which for a file container is its own filename, so it read
                    as a picture that had failed rather than one on its way.
                -->
                <div
                    v-else-if="kind === 'image'"
                    class="mx-auto bg-muted"
                    :class="rounded"
                    :style="frame"
                    aria-busy="true"
                    data-testid="file-pending"
                ></div>
                <!--
                    A video, in the browser's own player: its controls, nothing that starts by itself,
                    and `playsinline` so a phone plays it in the page rather than taking the screen.
                    Sized like a picture — at its own width, inside whatever the host gave it, the
                    still holding its shape until the first frame arrives — and black behind, because
                    a frame that does not fill its box is letterboxed in either theme.

                    By `given`, the picture's own rule, and not by a fallback of its own: that was
                    `var(--note-embed-inline-size, <width>px)`, and the editor writes `auto` into that
                    property whenever nobody chose a width, so the fallback never applied and the
                    player was its default 300 pixels until the file's header arrived — or, with
                    `preload="none"`, until somebody pressed play.
                -->
                <video
                    v-else-if="kind === 'video' && !videoFailed"
                    :class="['mx-auto block h-auto max-h-full max-w-full bg-black', rounded]"
                    :style="given"
                    :src="videoUrl"
                    :poster="posterUrl"
                    :width="config.width"
                    :height="config.height"
                    :aria-label="config.filename"
                    controls
                    :preload="preload"
                    playsinline
                    data-testid="file-video"
                    @error="videoFailed = true"
                ></video>
                <div
                    v-else-if="kind === 'video'"
                    class="flex flex-col items-start gap-2 rounded-lg border border-border p-5"
                    data-testid="file-video-unplayable"
                >
                    <p class="font-semibold [overflow-wrap:anywhere]">{{ config.filename }}</p>
                    <p class="text-[0.8125rem] text-muted-foreground">
                        This video cannot be played here. {{ formatSize(config.size) }} · {{ config.contentType }}
                    </p>
                    <a
                        :class="action"
                        :href="downloadUrl"
                        :download="config.filename"
                        data-testid="file-video-download"
                    >
                        Download
                    </a>
                </div>
                <PdfViewer
                    v-else-if="kind === 'pdf' && bytes"
                    :ctx="ctx"
                    :bytes="bytes"
                    :preview="ctx.mode !== 'full'"
                    @failed="failure = $event"
                />
                <OfficeViewer
                    v-else-if="kind === 'office' && office && bytes"
                    :key="config.blobId"
                    :ctx="ctx"
                    :bytes="bytes"
                    :format="office"
                    :filename="config.filename"
                    @failed="failure = $event"
                />
                <TextViewer
                    v-else-if="kind === 'text' && text && decoded"
                    :text="decoded.text"
                    :format="text"
                    :truncated="decoded.truncated"
                    :size="config.size"
                    :download-url="downloadUrl"
                    :filename="config.filename"
                />
                <p
                    v-else-if="kind === 'pdf' || kind === 'office' || (kind === 'text' && decoded === undefined)"
                    class="text-[0.875rem] text-muted-foreground select-none"
                >
                    Loading…
                </p>
                <div
                    v-else
                    class="flex flex-col items-start gap-2 rounded-lg border border-border p-5"
                    data-testid="file-card"
                >
                    <p class="font-semibold [overflow-wrap:anywhere]">{{ config.filename }}</p>
                    <p class="text-[0.8125rem] text-muted-foreground">
                        {{ formatSize(config.size) }} · {{ config.contentType }}
                    </p>
                    <a :class="action" :href="downloadUrl" :download="config.filename" data-testid="file-card-download">
                        Download
                    </a>
                </div>
            </div>
        </template>
    </div>
</template>
