/**
 * The shell's embed mounter — `ui.embed` for plugins, `embedRenderer()` for core views: a shadow root
 * on the caller's element, the shape and chrome decided, the recursion guard, and `EmbeddedContainer`
 * mounted inside.
 *
 * It lives with the components rather than in the plugin registry because it mounts one, and the
 * component tree imports the registry; `main.ts` hands it to the registry at startup instead.
 */
import EmbeddedContainer from "@/components/plugin/EmbeddedContainer.vue";
import { applyEmbedShape, embedShapeFor, reshapeWhenKnown, type EmbedOptions } from "@/components/plugin/embed-shape";
import { embedSheet, shellStylesheet } from "@/components/plugin/embed-sheets";
import { containerChain, viewKeyOf } from "@/lib/container-chain";
import { logger } from "@/lib/logger";
import { theme } from "@/lib/theme";
import { containerAvailable } from "@/state/containers";
import { nestedViewKey } from "@/state/view-state";
import { computed, createApp, h, shallowRef, watch, type ComputedRef } from "vue";

/**
 * Waits until `element` is in the document, for up to half a second of frames.
 *
 * A CodeMirror widget builds its DOM *before* the editor inserts it, so an embed's host element is
 * detached at the moment the plugin asks us to fill it — and an element with no ancestors cannot be
 * asked what is above it. Everything that depends on the answer has to wait for this.
 *
 * The budget is generous because the answer is used to **refuse** a mount, not to delay one: a
 * connected element returns on the first check and pays nothing, and only an element that never
 * arrives waits out the whole thing. Thirty frames is far past any real insertion and still finite.
 */
async function whenConnected(element: HTMLElement): Promise<boolean> {
    for (let attempt = 0; attempt < 30 && !element.isConnected; attempt += 1) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    return element.isConnected;
}

function placeholder(message: string): HTMLElement {
    const element = document.createElement("p");
    element.className = "note-embedded-message";
    element.textContent = message;
    return element;
}

/**
 * Mounts `EmbeddedContainer` into a fresh point inside `root`, themed and keyed under the view the
 * element is in. Returns the app and the theme watcher's stop.
 */
function mountEmbedded(
    element: HTMLElement,
    root: ShadowRoot,
    containerId: string,
    chrome: ComputedRef<"card" | "none">,
    options: EmbedOptions
): { app: ReturnType<typeof createApp>; stopTheme: () => void } {
    const readonly = options?.readonly === true;
    // Mounted into an element inside the root rather than into the root itself: Vue's `mount`
    // takes an `Element`, and `ContainerHost` does the same one level down.
    const point = document.createElement("div");
    point.className = "note-embedded-root";
    // Token values inherit across the boundary, but Tailwind's `dark:` variant compiles to a
    // `.dark` ancestor selector and a descendant combinator does not — the same reason
    // `ContainerHost` mirrors the class onto its own mount point.
    const applyTheme = () => point.classList.toggle("dark", theme.value === "dark");
    applyTheme();
    const stopTheme = watch(theme, applyTheme);
    root.replaceChildren(point);

    // Nested under whatever view this element is inside, so an embedded container's own view state
    // — which message of a thread is open, where its reader had scrolled — belongs to the tab it
    // is being read in and dies with it.
    const host = viewKeyOf(element);
    const viewKey = host ? nestedViewKey(host, containerId) : undefined;
    if (viewKey) {
        point.dataset.noteViewKey = viewKey;
    }

    // Mounted through a render function rather than as the root component itself, so that the
    // chrome above stays a live prop: `createApp`'s root props are read once and never again, and
    // the caption has to go when the frame does.
    const app = createApp({
        render: () =>
            h(EmbeddedContainer, {
                containerId,
                mode: options?.mode ?? "embed",
                chrome: chrome.value,
                // Not an attribute like `chrome` beside it: the frame is drawn by the host
                // *around* this element and needs to be visible from out there, while the caption
                // is drawn inside the shadow root by the component itself and nothing outside has
                // any business styling it.
                caption: options?.caption !== false,
                readonly,
                viewKey
            })
    });
    app.config.errorHandler = (error, _instance, info) => {
        logger.error(`embedded container ${containerId} failed`, info, error);
    };
    app.mount(point);
    return { app, stopTheme };
}

/** Draws a sentence in place of the embed, and returns the disposer `ui.embed` resolves to. */
function refuseEmbed(root: ShadowRoot, drawn: () => void, sentence: string): () => void {
    drawn();
    root.replaceChildren(placeholder(sentence));
    return () => root.replaceChildren();
}

/** `ui.embed`; see `UiApi.embed`. Provided to the plugin registry by `main.ts` (`provideEmbedder`). */
export async function embed(containerId: string, element: HTMLElement, options: EmbedOptions): Promise<() => void> {
    /*
     * **Space, before there is anything to put in it.**
     *
     * Everything below this line is asynchronous: the container's type has to be looked up, the
     * plugin's bundle fetched, its component mounted. Until that lands the element is empty and
     * therefore *nothing tall*, so a card drawn around it is a title bar with a hairline under it
     * — and then the content arrives and it jumps to its full height. A chat room with several in
     * it opens as a stack of bars popping one after another.
     *
     * The attribute says "on its way"; the stylesheet gives it a small quiet body while it is
     * there (`editor-document/style.css`). It cannot say *how* tall, because only the container
     * knows that and it is not here yet — what it buys is a card that looks like a card from the
     * first paint instead of a glitch, and the change when the content lands is one small step
     * rather than the whole height of the thing.
     */
    element.dataset.noteEmbedLoading = "";
    const drawn = (): void => {
        delete element.dataset.noteEmbedLoading;
    };

    // Its own shadow root, one level inside the embedding plugin's: the embedded plugin gets the
    // isolation every container instance gets, and the embedder cannot style what it embeds.
    const root = element.shadowRoot ?? element.attachShadow({ mode: "open" });
    root.adoptedStyleSheets = [shellStylesheet(), embedSheet];
    // A shadow host is `display: block` by default here; a reference is a word in a sentence.
    element.classList.toggle("note-reference-host", options?.mode === "reference");

    // Marked on the element the caller owns rather than passed to what is mounted inside it: the
    // frame is drawn by the *host* — the editor's `.cm-note-embed` rule — and it is drawn around
    // this element, which the embedded container cannot reach from inside its shadow root. The
    // same answer goes in as a prop, because the caption belongs to whatever the frame contains.
    // A reference is a badge, and a badge is never in a card: it sits inside a sentence.
    // A reference is a badge and is never in a card; otherwise the host's opinion wins if it has
    // one, because a host that draws its own caption knows something the type cannot: that the
    // shell's would be the second one on screen.
    //
    // **Asked of a connected element**, because half the answer is where on the page this is:
    // whether the container is filed under the one it is being drawn inside (`embedShapeFor`).
    // A CodeMirror widget builds its DOM before the editor inserts it, so the wait below is the
    // same one the recursion guard already needed, moved up to where the first question is asked.
    const mounts = options?.mode !== "reference";
    // It fails **closed**, and that is the part worth keeping. An element that never joins the
    // page cannot be asked what is above it, so there is no chain to check and no way to know
    // whether mounting here recurses; mounting anyway would spawn an embed that does the same,
    // detached and invisible, for as long as there is memory. Refusing costs nothing in exchange,
    // because an element outside the document renders to nobody either way.
    if (mounts && !(await whenConnected(element))) {
        return refuseEmbed(root, drawn, "This embed could not be placed on the page.");
    }
    const shape = shallowRef(await embedShapeFor(containerId, mounts ? element : undefined, options?.within));
    const chrome = computed(() => (options?.mode === "reference" ? "none" : (options?.chrome ?? shape.value.chrome)));
    const applyShape = (): void => applyEmbedShape(element, shape.value, chrome.value, options);
    applyShape();
    /*
     * **And asked again if that was decided without the container**, once it turns up.
     *
     * Taking a picture out of a page trashes it (ADR 0011), so the undo that puts the text back
     * mounts the embed while the row is still in the trash — no row, nothing to be part of, and
     * the picture came back wearing the card of something that lives somewhere else, and kept it
     * until the tab was reloaded. Reported 2026-09-21. The restore lands a settle later and
     * pushes the row (ADR 0103), which is the trigger here; `EmbeddedContainer` below is what
     * holds the id open for as long as this is on screen, and so what makes the row arrive at
     * all.
     *
     * **Only that one transition**, rather than every change to the row — which is the shape
     * this had first, and it was worse than the bug. The other half of the answer is a walk up
     * from this element (`containedIn`), so a re-ask while the element is between renders, or one
     * whose walk cannot reach a parent, answers "card" about a picture that is perfectly well
     * filed: the handles for resizing it vanish, mid-drag. A shape decided *with* the row in hand
     * is an answer, and answers are not revisited; a shape decided without one is not an answer
     * about that container at all.
     */
    const life = { showing: true };
    const stopShape = reshapeWhenKnown(containerId, element, mounts, options, shape, applyShape, life);

    /*
     * Whether there is anything to draw, said on the element the caller owns.
     *
     * A host that *decides* whether to embed at all needs this, and it cannot be an exception: a
     * document with a deleted container in it should keep saying so where the container was, so
     * the placeholder below is right for that case and the caller must not be interrupted. But an
     * invitation drawn as its event, or a message showing what an attachment was exported from,
     * are offers — and an offer that resolves to "you do not have access to this container" is an
     * empty grey box where the reader expected either a thing or nothing at all. Both of those
     * read this and fall back to the file they already have.
     *
     * The same attribute convention as `data-note-embed-chrome` right above, and read the same
     * way: after the mount resolves, off the element that was passed in.
     */
    // `containerAvailable`, not `findContainer`: hosts *act* on "unavailable" — an invitation
    // falls back to its `.ics`, a calendar card closes — so it is only said of a container that is
    // really not there for this reader. A copy still levelling (across a closed socket too) is
    // waited for; a read that failed without a refusal is not an answer, so the embed is mounted
    // and `EmbeddedContainer`'s live presence says what there is once it can be said.
    const available = await containerAvailable(containerId).catch((error: unknown) => {
        logger.debug(`could not tell whether ${containerId} is available`, error);
        return true;
    });
    element.dataset.noteEmbedState = available ? "ready" : "unavailable";

    // The last-resort guard against a loop of embeds. `ContainerApi.canEmbed` is what stops one
    // being *written*; this is what stops one already in a document from mounting containers until
    // the tab dies — a document written before that check existed, or one whose mirror had not yet
    // caught up with the keystroke that closed the ring.
    //
    // **A reference is exempt, and has to be.** It draws an icon and a name and mounts nothing at
    // all, so a chain of them cannot recurse, and a document naming itself is an ordinary thing to
    // write — the badge is how you point at the page you are on. Guarding it was a real bug: a
    // container dropped into itself is *deliberately* degraded to a reference, and this then
    // replaced that reference with a message about embedding, which is not what it was.
    if (mounts && containerChain(element).includes(containerId)) {
        return refuseEmbed(root, drawn, "This container is already open further up; it cannot embed itself.");
    }

    const { app, stopTheme } = mountEmbedded(element, root, containerId, chrome, options);
    drawn();
    return () => {
        life.showing = false;
        stopShape();
        stopTheme();
        app.unmount();
    };
}
