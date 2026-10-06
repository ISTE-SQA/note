<script setup lang="ts">
import { adaptDocument, declaresDarkSupport, parseThemeColour, undoAdaptation, type Adaptation } from "../lib/dark";
import { inlineReferences, renderableDocument, sanitiseMailHtml, withImages, withInlineParts } from "../lib/html";
import { foldQuotedHtml } from "../lib/quoted";
import { text } from "../lib/config";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { Button } from "@note/ui/button";
import { forwardFrameKeys } from "@note/ui/lib/frame-keys";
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
 * needs access to the document. The alternative is a box of some guessed height with the mail scrolling
 * inside it — which is what was here, and which is two scrollbars for one page of text and half a
 * screen of white under a three-line message. A mail is part of the page it is read on.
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
    /**
     * Draw this one mail on paper, whatever the reader's theme is — the toggle in the message header
     * (`MailEntry.vue`). Adapting is a guess about somebody else's design, and sometimes the guess is
     * wrong: a colour chart, a mail that is mostly one photograph, a design somebody needs to see as
     * it was sent. Then the honest answer is not "the original colours on a dark page", which is a
     * third thing nobody designed, but the mail exactly as it left: light.
     */
    light?: boolean;
}>();

const frame = ref<HTMLIFrameElement>();
const blocked = ref<string[]>([]);
const loadingImages = ref(false);
const imageFailure = ref("");
/** The cleaned body, before images are put back. Kept so loading them is a substitution, not a reparse. */
const cleaned = ref("");
/** The body actually in the frame — with images when they have been fetched. */
const shown = ref("");
/** The measured height of the document in the frame, in pixels. Zero until it has been measured once. */
const contentHeight = ref(0);

/**
 * Whether this mail is being drawn for a dark reader — which is the theme, unless this message has
 * been put on paper. Everything downstream reads this rather than the theme: the frame's ground, its
 * `color-scheme`, and whether the sender's colours are adapted at all.
 */
const dark = computed(() => props.ctx.platform.theme.value === "dark" && !props.light);

/**
 * Whether the sender styled this mail for a dark page themselves (`lib/dark.ts`). Such a mail is drawn
 * with the frame's colour scheme set to dark, so its own `prefers-color-scheme` rules apply, and its
 * colours are not touched.
 */
const selfStyled = computed(() => declaresDarkSupport(props.source));

/** The quoted trail while it is folded (`lib/quoted.ts`), which nobody can see. */
const FOLDED = "[data-note-quoted][hidden]";

/** What adapting the frame's current document overwrote, so it can be done again from the start. */
let adaptation: Adaptation = [];
/** Whether the folded trail has been adapted too — it is left out until somebody unfolds it. */
let trailAdapted = false;

/**
 * Adapts the frame's document for a dark reader, unless the sender did it or this mail is on paper.
 *
 * **Not the folded trail.** The last mail of a long conversation quotes every mail before it, so the
 * trail is most of the document, and adapting it was most of the cost of opening a thread in the dark
 * theme — for text that is hidden and that most readers never unfold. It is adapted when it is
 * unfolded, by taking this pass back and adapting the whole mail at once (`undoAdaptation` says why
 * not only the part that appeared).
 */
function adaptColours(frameDocument: Document): void {
    if (!dark.value || selfStyled.value) {
        return;
    }
    undoAdaptation(adaptation);
    adaptDocument(frameDocument, {
        except: FOLDED,
        record: adaptation,
        // The page the frame sits on, so a sender's white is that page and not a grey panel on it.
        surface: parseThemeColour(themeColours().background)
    });
    trailAdapted = frameDocument.querySelector(FOLDED) === null;
}

/**
 * The frame is exactly as tall as the mail, and never scrolls vertically.
 *
 * It was capped, with a "Show more" under it, which is what a mail client does when it cannot measure
 * a message — and this one can. What the cap actually bought was a *second* scrollbar inside the one
 * the reader was already using: the mail scrolled in its box, the box scrolled in the pane, and the
 * wheel moved whichever the pointer happened to be over. A message is part of the page it is read on.
 *
 * Sideways is the exception, and it is not the same thing. A mail laid out wider than the pane has to
 * scroll somewhere, and scrolling it in place is what every client does; `measure()` counts the bar
 * that does so, so it never costs the mail the vertical one this was written to be rid of.
 *
 * Long mail is dealt with where it should be: a conversation collapses the messages you are not
 * reading (`MailEntry.vue`), so the page is as long as what you asked to see.
 */
const frameHeight = computed(() => (contentHeight.value > 0 ? `${contentHeight.value}px` : "4rem"));

/** What a frame gets when its document cannot be reached at all, so the mail is at least readable. */
const UNMEASURABLE_HEIGHT = 384;

/**
 * The reader's own colours, read off the shadow root so the frame's floor matches the page around it.
 * A mail that sets its own colours overrides these; one that sets none stops being a white rectangle
 * in a dark window.
 *
 * **A mail put on paper takes paper instead**, and not the reader's tokens — a dark reader's
 * `--foreground` is nearly white, and handing it to a mail that is about to be drawn on white is how
 * a message switched to light mode comes back unreadable. The accent still comes from the theme: the
 * find marks belong to the reader's `Ctrl+F` rather than to the sender, in either mode.
 */
function themeColours(): {
    foreground: string;
    background: string;
    border: string;
    primary: string;
    primaryForeground: string;
    dark: boolean;
} {
    const host = props.ctx.root.host;
    const styles = getComputedStyle(host);
    const value = (token: string, fallback: string): string =>
        props.light ? fallback : styles.getPropertyValue(token).trim() || fallback;
    return {
        foreground: value("--foreground", dark.value ? "#e7e7e7" : "#111111"),
        background: value("--background", dark.value ? "#101010" : "#ffffff"),
        border: value("--border", dark.value ? "#454545" : "#d4d4d4"),
        // Only for the find marks, and only the accent: a mail is not styled in the reader's colours,
        // it is styled in the sender's.
        primary: styles.getPropertyValue("--primary").trim(),
        primaryForeground: styles.getPropertyValue("--primary-foreground").trim(),
        dark: dark.value
    };
}

/**
 * The sender's document, for the reader's `Ctrl+F` (ADR 0059).
 *
 * Handed up rather than searched here: what the panel asks is "where in this message", and a message
 * is this frame *and* the page around it — the attachment strip, an invitation drawn as an event. Only
 * `MailEntry.vue` has both. Reading it is the same access `measure()` already needs, and the frame
 * carries no `allow-scripts`, so nothing in here can use the origin it is given.
 */
defineExpose({
    body: (): HTMLElement | undefined => frame.value?.contentDocument?.body ?? undefined
});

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
 * is precisely the complaint this was written to answer. The body's height is its content's. The root
 * element is read for one thing only, and it is not a height of anything: `clientHeight` on it reports
 * the *viewport*, which is how {@link sidewaysGutter} finds what a horizontal scrollbar has taken.
 *
 * The observer matters as much as the first read: a mail's height changes when an image the reader has
 * just approved is inlined, and when the pane it sits in is narrowed and its tables reflow. A height
 * measured once is wrong within a second of being right.
 */
let observer: ResizeObserver | undefined;

function measure(): void {
    const view = frame.value?.contentWindow;
    const body = view?.document.body;
    if (!view || !body) {
        return;
    }
    const content = Math.max(body.scrollHeight, body.getBoundingClientRect().height);
    const height = Math.ceil(content + sidewaysGutter(view));
    if (height > 0) {
        contentHeight.value = height;
    }
}

/**
 * The height a horizontal scrollbar has taken out of the frame's viewport, and zero when there is none.
 *
 * A mail wider than the pane — a table laid out at 800px, a `<pre>` nobody wrapped — scrolls sideways,
 * which is right and is what every mail client does. But the bar that scrolls it stands *inside* the
 * frame, and a frame sized to the body alone is then ten pixels too short for its own contents: the
 * browser answers that by adding a **vertical** scrollbar for the ten pixels, so a message that fits
 * perfectly well gets a second bar and a wheel that moves the wrong thing. Giving the frame the bar's
 * height back is the whole fix, and it settles in one pass — the gutter depends on the width, which
 * this does not change.
 *
 * `innerHeight` counts the scrollbars and `documentElement.clientHeight` does not, so the difference is
 * exactly what the bar occupies — nothing where the platform draws them as an overlay, which is also
 * correct, because there it costs no height.
 */
function sidewaysGutter(view: Window): number {
    return Math.max(0, view.innerHeight - view.document.documentElement.clientHeight);
}

function onFrameLoad(): void {
    observer?.disconnect();
    const document = frame.value?.contentDocument;
    if (!document) {
        // No measurement is possible — a browser that refuses `contentDocument` on a sandboxed frame.
        // Falls back to what every version of this did before it was measured: a box of a plausible
        // size, with the mail scrolling inside it.
        contentHeight.value = UNMEASURABLE_HEIGHT;
        return;
    }
    // Before the first measurement: adapting writes colours only, but a mail whose look changes is a
    // mail whose height is best read afterwards. The fold changes the height outright, and goes first
    // so that the adaptation knows which of the trail is hidden — all of it, unless the reader had
    // unfolded it before this document was drawn.
    adaptation = [];
    applyFold(document);
    adaptColours(document);
    measure();
    if (document.body) {
        observer = new ResizeObserver(() => measure());
        observer.observe(document.body);
    }
    watchForPictures(document);
    watchForQuotes(document);
    watchForLinks(document);
    // The reader's shortcuts — `Ctrl+F` above all — from wherever the caret is in the mail. The same
    // one-directional access as the rest of this function; `frame-keys.ts` says which keys and why.
    forwardFrameKeys(document);
}

/**
 * A picture in a mail opens at the size of the window, like a picture anywhere else.
 *
 * The listener goes on the *frame's* document, which is reachable only because of `allow-same-origin`
 * — the same property the height measurement above depends on, and for the same one-directional
 * reason: this component reads the frame, nothing in the frame runs. The images are `data:` URIs by
 * then (`withInlineParts`, `withImages`), so the viewer needs nothing further to show them, and every
 * picture in the mail is the gallery the arrow keys walk.
 *
 * Re-attached on every load because a new `srcdoc` is a new document. The listener dies with it.
 */
/**
 * Whether the quoted trail of this reply is unfolded — the message's, not the reader's.
 *
 * A mail client folds the conversation away in every message and asks per message, because the reason
 * to open one is a sentence somebody half-remembers in *that* quote. It lasts as long as the mail is
 * on screen, like the paper switch above it (`MailEntry.vue`), and is reset by a new body rather than
 * carried into it.
 */
const quotedShown = ref(false);

/**
 * The fold, applied to the document in the frame.
 *
 * Written from out here because nothing in that document runs: it carries no `allow-scripts` and must
 * not, so a control drawn inside it can be clicked but cannot act, and this is what acts for it. The
 * same one-directional access `measure()` and the picture viewer already use.
 *
 * Run on every load as well as on every click, because `draw()` builds a fresh document from markup
 * that always carries the trail folded — a mail whose images have just been loaded, or that has been
 * put on paper, must not quietly re-fold a quote the reader opened.
 */
function applyFold(frameDocument: Document): void {
    for (const section of frameDocument.querySelectorAll("[data-note-quoted]")) {
        section.toggleAttribute("hidden", !quotedShown.value);
    }
    const label = quotedShown.value ? "Hide the quoted messages" : "Show the quoted messages";
    for (const toggle of frameDocument.querySelectorAll("[data-note-quote-toggle]")) {
        toggle.setAttribute("aria-expanded", String(quotedShown.value));
        toggle.setAttribute("aria-label", label);
        toggle.setAttribute("title", label);
    }
}

/**
 * The click on that control, heard from outside the frame.
 *
 * A `<button>` in a document with no script still takes focus and still fires a click — from the
 * pointer and from Enter and Space, which the browser synthesises for it — so the control is a real
 * one for a keyboard as well. All it is missing is somebody to listen, which is this.
 */
function watchForQuotes(frameDocument: Document): void {
    frameDocument.addEventListener("click", (event) => {
        if (!(event.target as Element | null)?.closest?.("[data-note-quote-toggle]")) {
            return;
        }
        quotedShown.value = !quotedShown.value;
        applyFold(frameDocument);
        if (quotedShown.value && !trailAdapted) {
            adaptColours(frameDocument);
        }
        // The observer would catch this a frame later; measuring now is what keeps the page from
        // jumping when a quote three screens long appears under the pointer.
        measure();
    });
}

/** What a link in a mail may open: the web, a new mail, a phone call. Never `javascript:` or `data:`. */
const OPENABLE = new Set(["http:", "https:", "mailto:", "tel:"]);

/**
 * A link in a mail opens from the page, not from the frame.
 *
 * The frame's own `target="_blank"` and `allow-popups` were enough in a browser and in the desktop
 * app, and are nothing in the Android app (reported 2026-10-06): its WebView has no second window
 * to open (`setSupportMultipleWindows(false)`), and what it does with a sandboxed frame's popup
 * never reaches the handler that sends every other link to the system browser. So the click is taken
 * here and repeated on an anchor in the page — the same kind of link every other view draws, which
 * every host already opens correctly. The click's user activation reaches the page as well (it
 * propagates to ancestor frames), so a browser still treats it as a popup somebody asked for.
 *
 * A link within the mail — a newsletter's `#contents` — is not one to open. A `srcdoc` document takes
 * the page's own URL as its base, so it resolves to *this application's* address with a fragment, and
 * opened a second copy of the app in a tab. It scrolls to what it names instead.
 */
function withoutHash(href: string): string {
    const at = href.indexOf("#");
    return at < 0 ? href : href.slice(0, at);
}

function watchForLinks(frameDocument: Document): void {
    frameDocument.addEventListener("click", (event) => {
        if (event.defaultPrevented || event.button !== 0) {
            return;
        }
        const link = (event.target as Element | null)?.closest?.("a");
        if (!link) {
            return;
        }
        let url: URL;
        try {
            url = new URL(link.href);
        } catch {
            return;
        }
        if (url.hash && withoutHash(url.href) === withoutHash(frameDocument.baseURI)) {
            event.preventDefault();
            const name = decodeURIComponent(url.hash.slice(1));
            const target = frameDocument.getElementById(name) ?? frameDocument.getElementsByName(name)[0];
            target?.scrollIntoView({ block: "start" });
            return;
        }
        if (!OPENABLE.has(url.protocol)) {
            return;
        }
        event.preventDefault();
        const host = frame.value?.parentElement;
        if (!host) {
            return;
        }
        const opener = document.createElement("a");
        opener.href = url.href;
        opener.target = "_blank";
        opener.rel = "noreferrer noopener";
        opener.hidden = true;
        host.appendChild(opener);
        opener.click();
        opener.remove();
    });
}

function watchForPictures(frameDocument: Document): void {
    frameDocument.addEventListener("click", (event) => {
        const image = (event.target as Element | null)?.closest?.("img");
        if (!(image instanceof frameDocument.defaultView!.HTMLImageElement) || !image.src) {
            return;
        }
        // A picture that is also a link is a link: the sender wrote it that way, and `watchForLinks`
        // is what handles it.
        // A blocked remote image is not a picture yet — it is the marker standing where one would be
        // if the reader asked for it.
        if (image.closest("a") || image.hasAttribute("data-note-blocked-src")) {
            return;
        }
        const pictures = [...frameDocument.querySelectorAll("img")]
            .filter(
                (candidate) =>
                    candidate.src && !candidate.closest("a") && !candidate.hasAttribute("data-note-blocked-src")
            )
            .map((candidate) => ({ src: candidate.src, alt: candidate.alt || undefined }));
        const index = pictures.findIndex((candidate) => candidate.src === image.src);
        props.ctx.ui.previewImage(pictures, { index: Math.max(index, 0) });
    });
}

function parse(): void {
    const result = sanitiseMailHtml(props.source);
    // After the sanitiser and never as part of it: this puts markup of *ours* into the document — a
    // wrapper around the quoted trail and the control that unfolds it — and adding it before the
    // stranger's markup has been cleaned would mean the sanitiser walking over our own.
    const folded = foldQuotedHtml(result.html);
    cleaned.value = folded.html;
    shown.value = folded.html;
    blocked.value = result.blocked;
    // A new body is a new decision about the trail: the reader unfolded *that* mail's quote, not the
    // one that replaced it.
    quotedShown.value = false;
    // A fresh body is a fresh measurement: keeping the old one leaves a long mail's height around a
    // short one until the observer catches up, which reads as a box that shrinks after it is drawn.
    contentHeight.value = 0;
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
 *
 * **All at once**, not one after another. A reply from Outlook carries every picture of every mail it
 * quotes — each signature's logo and its row of social icons, again for each message in the trail —
 * so the last mail of a long conversation holds dozens of parts, and fetched in turn the mail stayed
 * drawn without its pictures for one round trip per part.
 */
async function resolveStored(): Promise<void> {
    const wantedParts = inlineReferences(cleaned.value);
    const parts = new Map<string, string>();
    const images = new Map<string, string>();

    await Promise.all(
        props.attachments.map(async (attachment) => {
            const cid = text(attachment, "cid");
            const remote = text(attachment, "remoteUrl");
            const wanted = (cid && wantedParts.includes(cid)) || (remote && blocked.value.includes(remote));
            const blobId = text(attachment, "blobId");
            if (!wanted || !blobId) {
                return;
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
                // A part that will not load leaves its reference in place and draws as a broken
                // image, which is the honest picture of a mail whose stored bytes have gone missing.
            }
        })
    );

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

        // Together, for the reason `resolveStored` gives: a newsletter is fifteen pictures.
        const inline = new Map<string, string>();
        await Promise.all(
            (result.images ?? []).map(async (image) => {
                const bytes = await props.ctx.blobs.bytes(image.blobId, image.containerId);
                inline.set(image.url, await asDataUri(bytes));
            })
        );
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

/**
 * The frame steps out of the way of a drag (`pointer-events`), for as long as one is in flight.
 *
 * A mail's own HTML is a frame, and a frame is a document of its own: a drag over one is the *inner*
 * document's to answer, and it answers nothing — so a container dragged onto the body of an open mail
 * got the "no" cursor over the largest thing on screen, and the thread underneath, which does take
 * one into the reply, never heard about it. Nothing inside the frame is dragged onto, so it loses
 * nothing by being transparent while the pointer is carrying something.
 *
 * On the document rather than on this element, because by the time the pointer is over the frame it
 * is too late to ask: the events are already going somewhere else. `dragstart` is composed and
 * bubbles out of every shadow root in the page, so the sidebar's row reaches this.
 */
const dragInFlight = ref(false);
const startedDrag = (): void => {
    dragInFlight.value = true;
};
const endedDrag = (): void => {
    dragInFlight.value = false;
};

onMounted(() => {
    parse();
    document.addEventListener("dragstart", startedDrag, true);
    document.addEventListener("dragend", endedDrag, true);
    document.addEventListener("drop", endedDrag, true);
});
onBeforeUnmount(() => {
    observer?.disconnect();
    document.removeEventListener("dragstart", startedDrag, true);
    document.removeEventListener("dragend", endedDrag, true);
    document.removeEventListener("drop", endedDrag, true);
});
watch(() => props.source, parse);
watch(
    () => props.attachments,
    () => void resolveStored()
);
// The frame is a document of its own and does not inherit the theme; it is redrawn when the shell's
// changes, rather than left as a light rectangle in a dark window — and when the reader puts this one
// message on paper, which is the same question asked about one mail. A fresh document rather than
// undoing the writes: what the adaptation overwrote is the sender's own markup, and drawing it again
// is the one way back that cannot miss a property.
watch(dark, draw);
</script>

<template>
    <div class="flex flex-col gap-2">
        <div
            v-if="blocked.length > 0"
            class="flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted px-[0.6rem] py-[0.45rem]"
        >
            <span class="min-w-48 flex-1 text-[0.8125rem] text-muted-foreground">
                {{ blocked.length }} remote {{ blocked.length === 1 ? "image" : "images" }} not loaded
            </span>
            <!--
                `@note/ui`'s `Button`, not a `<button>` wearing `.mail-button`: that class went when this
                plugin's stylesheet became utilities, and nothing removed it from here — so the one
                control in the reader was drawn by the user agent, a grey system button in a themed
                banner, with no focus ring and no disabled state but the browser's own.
            -->
            <Button
                variant="outline"
                size="sm"
                type="button"
                :disabled="loadingImages"
                data-tip="Loading them tells the sender you opened this."
                @click="loadImages"
            >
                {{ loadingImages ? "Loading…" : "Load images" }}
            </Button>
        </div>
        <p v-if="imageFailure" class="px-[0.1rem] py-2 text-destructive">{{ imageFailure }}</p>

        <!-- `title` on a frame is its name, not a tooltip: no browser draws one over a frame, and a
             screen reader has nothing else to announce this by. -->
        <iframe
            ref="frame"
            class="block h-[28rem] w-full border-0 bg-transparent"
            :class="dragInFlight ? 'pointer-events-none' : ''"
            title="Message, as it was sent"
            sandbox="allow-popups allow-popups-to-escape-sandbox allow-same-origin"
            referrerpolicy="no-referrer"
            :style="{
                height: frameHeight,
                // What a frame's `prefers-color-scheme` answers is the colour scheme of the element that
                // embeds it, so this is what lets a mail's own dark rules apply.
                ...(dark && selfStyled ? { colorScheme: 'dark' } : {})
            }"
            @load="onFrameLoad"
        ></iframe>
    </div>
</template>
