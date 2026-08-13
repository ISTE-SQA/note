<script setup lang="ts">
import { inlineReferences, renderableDocument, sanitiseMailHtml, withImages, withInlineParts } from "./html";
import { text } from "./config";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";

/**
 * A mail drawn as the sender wrote it, inside a frame that cannot do anything else.
 *
 * ## The isolation, in order of what stops what
 *
 * 1. **`sandbox`, without `allow-scripts`.** No script in the document runs — not an inline one, not
 *    one the sanitiser missed, not an event handler. That is a guarantee from the browser rather than
 *    from this file, and it is the load-bearing one. `allow-popups` is granted so that clicking a link
 *    in a mail does what clicking a link should, with `allow-popups-to-escape-sandbox` beside it so the
 *    page that opens is an ordinary page rather than an inert one.
 * 2. **A CSP inside the document** (`renderableDocument`), `default-src 'none'`, so nothing loads even
 *    if something in the markup names a URL — and `script-src 'none'` in it too, so the *content* is
 *    refused execution independently of the frame's attributes.
 * 3. **The sanitiser** (`html.ts`), which removes what should never have been there and holds back
 *    remote images until they are asked for.
 *
 * Three layers for one document is not belt and braces for its own sake: each of them fails in a
 * different way. A sandbox attribute can be edited out by a careless change here; a CSP cannot stop
 * markup that was never fetched from being ugly; a sanitiser cannot be trusted against a parser
 * differential. Together the mail has to defeat all three.
 *
 * ## Why `allow-same-origin` is in that list and is not a hole in it
 *
 * An iframe cannot tell its host how tall its content is; the host has to measure it, and measuring
 * needs access to the document. The alternative was a fixed-height box with a "Show more" that opened
 * it to 85vh — which is what was here, and which showed a three-line mail followed by half a screen of
 * empty white. A reading pane that is mostly padding is a worse product than one that is measured.
 *
 * The pairing that is dangerous is `allow-scripts` **with** `allow-same-origin`: a document that can
 * both run code and reach its host's origin can take its own sandbox off. Without `allow-scripts` there
 * is nothing in the frame to use the origin — no script, no fetch, no storage access, because all three
 * are code. What the origin buys is one thing, in one direction: this component can read
 * `scrollHeight`.
 */
const props = defineProps<{
    ctx: ContainerContext;
    source: string;
    containerId: string;
    /**
     * The message's file children. Two jobs: resolving the `cid:` parts the body refers to, and
     * finding the remote images that were fetched and stored on a previous visit — the record of a
     * decision somebody already made about this mail (`main.ts`, `loadImages`).
     */
    attachments: Container[];
}>();

const frame = ref<HTMLIFrameElement>();
const blocked = ref<string[]>([]);
const loadingImages = ref(false);
const imageFailure = ref("");
const expanded = ref(false);
/** The cleaned body, before images are put back. Kept so loading them is a substitution, not a reparse. */
const cleaned = ref("");
/** The body actually in the frame — with images when they have been fetched. */
const shown = ref("");
/** The measured height of the document in the frame, in pixels. Zero until it has been measured once. */
const contentHeight = ref(0);

/**
 * How tall a message may be before it is cut off and offered a "Show more".
 *
 * A number rather than a fraction of the viewport, because the thing this has to fit inside is a
 * message card in a thread, not the window: three long mails that each claim 70% of the screen make a
 * conversation you cannot skim. Anything shorter than this is drawn whole and has no button at all.
 */
const COLLAPSED_MAX = 640;

const dark = computed(() => props.ctx.platform.theme.value === "dark");

/** Taller than the cap, and currently cut off — the only state in which "Show more" means anything. */
const overflowing = computed(() => contentHeight.value > COLLAPSED_MAX);

const frameHeight = computed(() => {
    if (contentHeight.value === 0) {
        // Not measured yet — a browser that refused the measurement, or the first frame before load.
        // A sensible box rather than a collapsed one, so a mail is never a 0px strip.
        return "28rem";
    }
    const height = expanded.value ? contentHeight.value : Math.min(contentHeight.value, COLLAPSED_MAX);
    return `${height}px`;
});

/**
 * The reader's own colours, read off the shadow root so the frame's floor matches the page around it.
 * A mail that sets its own colours overrides these; one that sets none stops being a white rectangle
 * in a dark window.
 */
function themeColours(): { foreground: string; background: string; border: string; dark: boolean } {
    const host = props.ctx.root.host;
    const styles = getComputedStyle(host);
    const value = (token: string, fallback: string): string => styles.getPropertyValue(token).trim() || fallback;
    return {
        foreground: value("--foreground", dark.value ? "#e7e7e7" : "#111111"),
        background: value("--background", dark.value ? "#101010" : "#ffffff"),
        border: value("--border", dark.value ? "#454545" : "#d4d4d4"),
        dark: dark.value
    };
}

function draw(): void {
    const element = frame.value;
    if (!element) {
        return;
    }
    // `srcdoc` rather than a blob URL: a blob URL would need a fetch, and `default-src 'none'` in the
    // document means there is nothing in this frame that is allowed to make one.
    element.srcdoc = renderableDocument(shown.value, themeColours());
}

/**
 * Measuring the document in the frame, and keeping the measurement current.
 *
 * **The body, never the root element.** `documentElement.scrollHeight` is at least the height of the
 * viewport it is displayed in — which here is the frame, whose height is what this is measuring — so
 * reading it means asking a box how tall it is and being told how tall it already is. A short mail in
 * a 28rem frame measured 28rem and stayed there, with the empty half of the box below the text, which
 * is precisely the complaint this was written to answer. The body's height is its content's.
 *
 * The observer matters as much as the first read: a mail's height changes when an image the reader has
 * just approved is inlined, and when the pane it sits in is narrowed and its tables reflow. A height
 * measured once is wrong within a second of being right.
 */
let observer: ResizeObserver | undefined;

function measure(): void {
    const body = frame.value?.contentDocument?.body;
    if (!body) {
        return;
    }
    const height = Math.ceil(Math.max(body.scrollHeight, body.getBoundingClientRect().height));
    if (height > 0) {
        contentHeight.value = height;
    }
}

function onFrameLoad(): void {
    observer?.disconnect();
    const document = frame.value?.contentDocument;
    if (!document) {
        // No measurement is possible; `frameHeight` keeps its fallback and the mail scrolls in a box,
        // which is what every version of this before the measurement did.
        return;
    }
    measure();
    if (document.body) {
        observer = new ResizeObserver(() => measure());
        observer.observe(document.body);
    }
}

function parse(): void {
    const result = sanitiseMailHtml(props.source);
    cleaned.value = result.html;
    shown.value = result.html;
    blocked.value = result.blocked;
    // A fresh body is a fresh measurement: keeping the old one leaves a long mail's height around a
    // short one until the observer catches up, which reads as a box that shrinks after it is drawn.
    contentHeight.value = 0;
    expanded.value = false;
    draw();
    void resolveStored();
}

/**
 * Everything this message already has bytes for, put into the body without asking anybody.
 *
 * Two kinds, and the same reasoning covers both. The `cid:` parts arrived *with* the mail, so drawing
 * them tells nobody anything. The remote images are here because somebody looked at this mail and said
 * to load them — that decision was made once, it was recorded by storing the bytes as containers of
 * this message (`loadImages`), and asking again on every visit would be a client that does not
 * remember what it was told.
 *
 * Run again whenever the attachments change, because they are listed asynchronously by the parent and
 * are routinely still empty when this first draws.
 */
async function resolveStored(): Promise<void> {
    const wantedParts = inlineReferences(cleaned.value);
    const parts = new Map<string, string>();
    const images = new Map<string, string>();

    for (const attachment of props.attachments) {
        const cid = text(attachment, "cid");
        const remote = text(attachment, "remoteUrl");
        const wanted = (cid && wantedParts.includes(cid)) || (remote && blocked.value.includes(remote));
        if (!wanted) {
            continue;
        }
        const blobId = text(attachment, "blobId");
        if (!blobId) {
            continue;
        }
        try {
            const bytes = await props.ctx.blobs.bytes(blobId, attachment.id);
            const inline = await asDataUri(bytes, text(attachment, "contentType"));
            if (cid) {
                parts.set(cid, inline);
            } else {
                images.set(remote, inline);
            }
        } catch {
            // A part that will not load leaves its reference in place and draws as a broken image,
            // which is the honest picture of a mail whose stored bytes have gone missing.
        }
    }

    if (parts.size > 0) {
        cleaned.value = withInlineParts(cleaned.value, parts);
        shown.value = withInlineParts(shown.value, parts);
    }
    if (images.size > 0) {
        shown.value = withImages(shown.value, images);
        blocked.value = blocked.value.filter((url) => !images.has(url));
    }
    if (parts.size > 0 || images.size > 0) {
        draw();
    }
}

/**
 * Fetching the images a person has just asked for.
 *
 * Through the **service**, never from here. Plugin code is held to `img-src 'self'` and
 * `connect-src 'self'` (D4), so the browser is not able to make this request — and should not be: the
 * whole point of blocking them is that a fetch from *this* machine is what tells the sender the mail
 * was opened. The service fetches them and stores each one as a file container of this message, so
 * what comes back is bytes that are now part of the mail like any attachment — and the reason this
 * question is asked once per message rather than once per reading.
 */
async function loadImages(): Promise<void> {
    loadingImages.value = true;
    imageFailure.value = "";
    try {
        const result = (await props.ctx.rpc({
            containerId: props.containerId,
            action: "loadImages",
            payload: { urls: blocked.value }
        })) as { images?: { url: string; blobId: string; containerId: string }[] };

        const inline = new Map<string, string>();
        for (const image of result.images ?? []) {
            const bytes = await props.ctx.blobs.bytes(image.blobId, image.containerId);
            inline.set(image.url, await asDataUri(bytes));
        }
        shown.value = withImages(cleaned.value, inline);
        blocked.value = blocked.value.filter((url) => !inline.has(url));
        draw();
    } catch (error) {
        imageFailure.value = error instanceof Error ? error.message : "The images could not be loaded.";
    } finally {
        loadingImages.value = false;
    }
}

/** Bytes to a `data:` URI, which is the only image source this document's CSP allows. */
async function asDataUri(bytes: ArrayBuffer, contentType?: string): Promise<string> {
    const blob = new Blob([bytes], contentType ? { type: contentType } : undefined);
    return await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error ?? new Error("unreadable"));
        reader.readAsDataURL(blob);
    });
}

onMounted(parse);
onBeforeUnmount(() => observer?.disconnect());
watch(() => props.source, parse);
watch(
    () => props.attachments,
    () => void resolveStored()
);
// The frame is a document of its own and does not inherit the theme; it is redrawn when the shell's
// changes, rather than left as a light rectangle in a dark window.
watch(dark, draw);
</script>

<template>
    <div class="mail-html">
        <div v-if="blocked.length > 0" class="mail-html-bar">
            <span class="mail-html-bar-text">
                {{ blocked.length }} remote {{ blocked.length === 1 ? "image is" : "images are" }} not loaded. Loading
                them tells the sender you opened this.
            </span>
            <button class="mail-button" type="button" :disabled="loadingImages" @click="loadImages">
                {{ loadingImages ? "Loading…" : "Load images" }}
            </button>
        </div>
        <p v-if="imageFailure" class="mail-note mail-note-bad">{{ imageFailure }}</p>

        <iframe
            ref="frame"
            class="mail-html-frame"
            title="Message, as it was sent"
            sandbox="allow-popups allow-popups-to-escape-sandbox allow-same-origin"
            referrerpolicy="no-referrer"
            :style="{ height: frameHeight }"
            @load="onFrameLoad"
        ></iframe>

        <!-- Only when there is something more to show. A button that opens a box to the same size it
             already had is the empty half-screen this replaced. -->
        <button
            v-if="overflowing"
            class="mail-button mail-button-quiet mail-html-more"
            type="button"
            @click="expanded = !expanded"
        >
            {{ expanded ? "Show less" : "Show the rest of this message" }}
        </button>
    </div>
</template>
