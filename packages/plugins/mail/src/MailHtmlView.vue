<script setup lang="ts">
import { inlineReferences, renderableDocument, sanitiseMailHtml, withImages, withInlineParts } from "./html";
import { text } from "./config";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed, onMounted, ref, watch } from "vue";

/**
 * A mail drawn as the sender wrote it, inside a frame that cannot do anything else.
 *
 * ## The isolation, in order of what stops what
 *
 * 1. **`sandbox`, with no `allow-scripts` and no `allow-same-origin`.** The document has an opaque
 *    origin: no scripts, no cookies, no storage, no access to this page, no top-level navigation. Only
 *    `allow-popups` is granted, so that clicking a link in a mail does what clicking a link should;
 *    `allow-popups-to-escape-sandbox` goes with it so the page that opens is an ordinary page rather
 *    than an inert one, which is what a person who clicked a link is asking for.
 * 2. **A CSP inside the document** (`renderableDocument`), `default-src 'none'`, so nothing loads even
 *    if something in the markup names a URL.
 * 3. **The sanitiser** (`html.ts`), which removes what should never have been there and holds back
 *    remote images until they are asked for.
 *
 * Three layers for one document is not belt and braces for its own sake: each of them fails in a
 * different way. A sandbox attribute can be edited out by a careless change here; a CSP cannot stop
 * markup that was never fetched from being ugly; a sanitiser cannot be trusted against a parser
 * differential. Together the mail has to defeat all three.
 *
 * ## Why the frame does not size itself
 *
 * An iframe cannot report its content height without scripts running inside it, and scripts running
 * inside it is the one thing this whole component exists to prevent. So the frame gets a height and
 * the mail scrolls within it — the same thing every mail client's reading pane does — with a control
 * to give it the room a long message needs.
 */
const props = defineProps<{
    ctx: ContainerContext;
    source: string;
    containerId: string;
    /** The message's attachments, so the `cid:` parts the body refers to can be resolved. */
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

const dark = computed(() => props.ctx.platform.theme.value === "dark");

/**
 * The reader's own colours, read off the shadow root so the frame's floor matches the page around it.
 * A mail that sets its own colours overrides these; one that sets none stops being a white rectangle
 * in a dark window.
 */
function themeColours(): { foreground: string; background: string; dark: boolean } {
    const host = props.ctx.root.host;
    const styles = getComputedStyle(host);
    const value = (token: string, fallback: string): string => styles.getPropertyValue(token).trim() || fallback;
    return {
        foreground: value("--foreground", dark.value ? "#e7e7e7" : "#111111"),
        background: value("--background", dark.value ? "#101010" : "#ffffff"),
        dark: dark.value
    };
}

function draw(): void {
    const element = frame.value;
    if (!element) {
        return;
    }
    // `srcdoc` rather than a blob URL: a blob URL is same-origin, and the point of the sandbox is that
    // this document has no origin at all.
    element.srcdoc = renderableDocument(shown.value, themeColours());
}

function parse(): void {
    const result = sanitiseMailHtml(props.source);
    cleaned.value = result.html;
    shown.value = result.html;
    blocked.value = result.blocked;
    draw();
    void resolveInlineParts();
}

/**
 * The mail's own inline images, put in as soon as they can be read.
 *
 * Unlike the remote ones there is nothing to ask about: these bytes arrived with the message and are
 * already stored, so displaying them tells nobody anything. They are fetched after the first draw
 * rather than before it, so a mail with a slow attachment still appears immediately.
 */
async function resolveInlineParts(): Promise<void> {
    const wanted = inlineReferences(cleaned.value);
    if (wanted.length === 0) {
        return;
    }
    const byCid = new Map<string, Container>();
    for (const attachment of props.attachments) {
        const cid = text(attachment, "cid");
        if (cid && wanted.includes(cid)) {
            byCid.set(cid, attachment);
        }
    }

    const parts = new Map<string, string>();
    for (const [cid, attachment] of byCid) {
        const blobId = text(attachment, "blobId");
        if (!blobId) {
            continue;
        }
        try {
            const bytes = await props.ctx.blobs.bytes(blobId, attachment.id);
            parts.set(cid, await asDataUri(bytes, text(attachment, "contentType")));
        } catch {
            // A part that will not load leaves its `cid:` in place and draws as a broken image, which
            // is the honest picture of a mail whose attachment is missing.
        }
    }
    if (parts.size > 0) {
        cleaned.value = withInlineParts(cleaned.value, parts);
        shown.value = withInlineParts(shown.value, parts);
        draw();
    }
}

/**
 * Fetching the images a person has just asked for.
 *
 * Through the **service**, never from here. Plugin code is held to `img-src 'self'` and
 * `connect-src 'self'` (D4), so the browser is not able to make this request — and should not be: the
 * whole point of blocking them is that a fetch from *this* machine is what tells the sender the mail
 * was opened. The service fetches them, the platform stores them as blobs, and what comes back is
 * bytes that were already going to be stored.
 */
async function loadImages(): Promise<void> {
    loadingImages.value = true;
    imageFailure.value = "";
    try {
        const result = (await props.ctx.rpc({
            containerId: props.containerId,
            action: "loadImages",
            payload: { urls: blocked.value }
        })) as { images?: { url: string; blobId: string }[] };

        const inline = new Map<string, string>();
        for (const image of result.images ?? []) {
            const bytes = await props.ctx.blobs.bytes(image.blobId, props.containerId);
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

/** Bytes to a `data:` URI, which is the only image source a frame with no origin can use. */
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
watch(() => props.source, parse);
// The attachments are listed by the parent asynchronously and are routinely still empty when this
// first draws — which is why the inline parts are resolved again when they arrive, rather than only
// at parse time. Without this a newsletter's own logo stayed a broken image until it was reopened.
watch(
    () => props.attachments,
    () => void resolveInlineParts()
);
// The frame is a document of its own and does not inherit the theme; it is redrawn when the shell's
// changes, rather than left as a light rectangle in a dark window.
watch(dark, draw);
</script>

<template>
    <div class="mail-html" :data-expanded="expanded || undefined">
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
            sandbox="allow-popups allow-popups-to-escape-sandbox"
            referrerpolicy="no-referrer"
        ></iframe>

        <button class="mail-button mail-button-quiet mail-html-more" type="button" @click="expanded = !expanded">
            {{ expanded ? "Show less" : "Show more" }}
        </button>
    </div>
</template>
