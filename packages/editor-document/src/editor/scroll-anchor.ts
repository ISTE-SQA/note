import type { EditorView } from "@codemirror/view";
import { ViewPlugin, type PluginValue, type ViewUpdate } from "@codemirror/view";
import type { Extension } from "@codemirror/state";

/**
 * Keeping the reader where they are while the page above them changes height.
 *
 * A document is full of things that arrive late and are not the size of the space they were drawn in:
 * an embedded table mounting, a picture loading, a paragraph a collaborator added two screens up.
 * Each of them moves everything below it, and everything below it is what the reader is looking at.
 * The answer is as old as the problem — remember what is at the top of the window and where it is,
 * and when the layout changes, put it back.
 *
 * **CodeMirror does this, and here it never runs.** Its measure pass anchors on the block at the top
 * of the scroll offset and corrects the scroller afterwards, but only when the scroller is its own,
 * when the editor has focus, or within 100ms of a wheel or a touch. This editor scrolls in the pane's
 * `ScrollArea` rather than in `.cm-scroller` (`style.css`), so the first is never true; a reader who
 * is *reading* has clicked nothing, so the second is not either; and a container that mounts a beat
 * after the wheel that brought it into view misses the third. Scrolling up through a page of embeds
 * therefore shrank the document as each card left the viewport — corrected, because the wheel was
 * recent — and then said nothing at all when they grew back. Reported 2026-08-28: "I am further up
 * before being reset back a bit again."
 *
 * ## The anchor is a drawn element, found by document position
 *
 * The obvious anchor is CodeMirror's own — the line block at the top of the window, and how tall the
 * document is above it. It cannot be used here, for a reason worth writing down: where a line *is*
 * may only be asked inside a `requestMeasure` read, and those run **after** the pass that re-reads
 * the line heights. The answer is therefore always the layout as it is *after* whatever moved the
 * page, and the drift measured against it is always zero. Every correction was a no-op, measured.
 *
 * What is on the screen does not have that problem. An element is marked from the scroll handler,
 * before anything has changed, and `getBoundingClientRect` answers at any moment because it is the
 * browser's layout and not the editor's model. It is also the more honest question: what moved under
 * the reader is a thing they can see.
 *
 * It is remembered as a **position** and resolved to whatever is drawn there when the time comes,
 * because a scroll redraws the viewport and the line at the top of the window is then a different
 * element saying the same words. Kept as the element itself, every correction that mattered was
 * skipped for want of an anchor — the two remaining jumps in a sixteen-step scroll, measured, were
 * exactly the two redraws. The window is inside the drawn range by definition, so there is always
 * something there to find.
 *
 * ## It is a position, not a delta
 *
 * Each correction asks where the anchor *is now* against where it *was*, rather than adding up
 * changes. So when the editor does have focus and CodeMirror has already put the page back, the
 * answer is zero and nothing happens: two mechanisms doing the same arithmetic cannot double it. And
 * every scroll — the reader's, a `scrollIntoView`, a search landing on a hit — re-marks, so a
 * correction is never computed against a place the reader has already left.
 */

/** Sub-pixel drift is the browser's rounding, not the layout moving. */
const SLACK = 1;

/**
 * The element that actually scrolls this editor, which is somebody else's — or nothing, when the
 * editor scrolls itself and none of this applies.
 *
 * **An editor that scrolls itself is CodeMirror's business and must be left alone.** The composer
 * keeps its own scroller (`style.css`), and it is nested in a conversation that has one too: an
 * anchor taken in the composer and a correction applied to the transcript around it would jump the
 * page for anybody who scrolled inside a long draft.
 *
 * Otherwise, out through the shadow root the plugin mounts in, because the `ScrollArea`'s viewport
 * belongs to the pane and the editor is several levels inside it.
 */
function scrollerOf(view: EditorView): HTMLElement | null {
    if (getComputedStyle(view.scrollDOM).overflowY !== "visible") {
        return null;
    }
    let node: Node | null = view.scrollDOM.parentNode;
    while (node) {
        if (node instanceof ShadowRoot) {
            node = node.host;
            continue;
        }
        if (!(node instanceof HTMLElement)) {
            return null;
        }
        const overflow = getComputedStyle(node).overflowY;
        if (overflow === "auto" || overflow === "scroll") {
            return node;
        }
        node = node.parentNode;
    }
    return null;
}

class ScrollAnchor implements PluginValue {
    private scroller: HTMLElement | null;
    /** What is at the top of the window, and how far above the window's edge it starts. */
    private anchor: { pos: number; offset: number } | null = null;
    private readonly observer: ResizeObserver;
    private readonly onScroll = (): void => this.mark();

    constructor(private readonly view: EditorView) {
        this.scroller = null;
        // The catch-all: anything that changes the height of the document changes the height of this
        // element, whoever caused it and whether or not they thought to say so.
        this.observer = new ResizeObserver(() => this.hold());
        this.observer.observe(view.contentDOM);
    }

    /**
     * Put the page back where the reader left it, if something has moved it.
     *
     * Safe to call from anywhere and as often as anybody likes: it reads the DOM, it writes a scroll
     * position, and it asks nothing of the editor that the editor might refuse mid-update.
     */
    hold(): void {
        // A card's observer can fire for a view that is being taken down — the shell remounting its
        // panes when the window crosses the phone breakpoint, say — and CodeMirror's own position
        // lookups throw on a view whose DOM has already been dismantled.
        if (!this.view.dom.isConnected) {
            return;
        }
        const scroller = this.window();
        const anchor = this.anchor;
        const element = anchor ? this.elementAt(anchor.pos) : null;
        if (!scroller || !anchor || !element) {
            // Nothing to hold against — the anchor fell outside what is drawn, or this is the first
            // change since the view opened. Take one now, so the next change is covered.
            this.mark();
            return;
        }
        const drift = element.getBoundingClientRect().top - scroller.getBoundingClientRect().top - anchor.offset;
        if (Math.abs(drift) < SLACK) {
            return;
        }
        scroller.scrollTop += drift;
        // From where the page has actually ended up, which at the top of the document is not where it
        // was sent: a scroller that cannot take the correction is not still owed it.
        this.mark();
    }

    /**
     * The pane this editor is being read in, and the listener that keeps the anchor honest.
     *
     * Resolved on use rather than at construction: a view is often created before it is in the page,
     * and an editor with no window above it yet is one whose scroller is still `null`. Re-resolved
     * whenever the one we have has left the document, which is a pane being torn down around a view
     * that outlives it.
     */
    private window(): HTMLElement | null {
        const found = this.scroller?.isConnected === true ? this.scroller : scrollerOf(this.view);
        if (found !== this.scroller) {
            this.scroller?.removeEventListener("scroll", this.onScroll);
            found?.addEventListener("scroll", this.onScroll, { passive: true });
            this.scroller = found;
        }
        return found;
    }

    private mark(): void {
        const scroller = this.window();
        if (!scroller) {
            this.anchor = null;
            return;
        }
        const top = scroller.getBoundingClientRect().top;
        // The first thing the reader can see any of. Each child of the content is a line or a block
        // — a card, a gap standing in for what is not drawn — and any of them will do as a landmark.
        for (const element of this.view.contentDOM.children) {
            const box = element.getBoundingClientRect();
            if (box.bottom > top + SLACK) {
                try {
                    this.anchor = { pos: this.view.posAtDOM(element), offset: box.top - top };
                } catch {
                    this.anchor = null;
                }
                return;
            }
        }
        this.anchor = null;
    }

    /** The line or block the anchor is in, as it is drawn *now*. */
    private elementAt(pos: number): Element | null {
        const { from, to } = this.view.viewport;
        if (pos < from || pos > to) {
            return null;
        }
        let at: { node: Node; offset: number };
        try {
            at = this.view.domAtPos(pos);
        } catch {
            // Mid-teardown, or mid-update: there is nothing drawn to hold against this frame.
            return null;
        }
        let node: Node | null = at.node === this.view.contentDOM ? (at.node.childNodes[at.offset] ?? null) : at.node;
        while (node && node.parentNode !== this.view.contentDOM) {
            node = node.parentNode;
        }
        return node instanceof Element ? node : null;
    }

    /** A position is a position in the *document*, so an edit above the anchor moves it. */
    update(update: ViewUpdate): void {
        if (update.docChanged && this.anchor) {
            this.anchor = { ...this.anchor, pos: update.changes.mapPos(this.anchor.pos, -1) };
        }
    }

    destroy(): void {
        this.observer.disconnect();
        this.scroller?.removeEventListener("scroll", this.onScroll);
    }
}

const anchorPlugin = ViewPlugin.fromClass(ScrollAnchor);

/**
 * Keeps the line at the top of the window in place when content above it changes height, for an editor
 * that scrolls in the pane rather than in `.cm-scroller`. See the module comment.
 */
export function scrollAnchor(): Extension {
    return anchorPlugin;
}

/**
 * "Something in the document has changed height." Said by whoever knows it first — a card whose
 * container has just arrived — so the page is put back in the same frame rather than a frame later,
 * which is the difference between nothing happening and a flinch.
 */
export function holdScrollPosition(view: EditorView): void {
    view.plugin(anchorPlugin)?.hold();
}
