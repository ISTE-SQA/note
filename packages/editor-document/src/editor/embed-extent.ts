import { EMBED_EXTENT_ATTRIBUTE } from "@note/plugin-api";
import { findAllMarked } from "./embed-nav.js";

/**
 * Where a block embed's container actually drew, measured through its shadow roots.
 *
 * A module of its own because it is geometry and nothing else: the card's frame is the page's width,
 * the container inside it may be narrower (or wider, and scrolled), and the ring, the ⋯ button and a
 * click beside the content all need the visible edges of what was drawn rather than the frame's.
 */

/**
 * Where the container's own edges are, as insets from the frame it was given.
 *
 * The frame is the width of the page and stays that way — a frame that measured its contents would
 * make the document as wide as the widest table in it, which is what `contain: inline-size` on the
 * card is there to prevent. So a table three short columns wide sits in a box far wider than itself,
 * and everything the editor drew against that box was out in the empty part of it: the ⋯ button a
 * hand's width to the right of the grid, and the selection ring a page-wide rectangle around a
 * half-page table.
 *
 * A container that knows it is smaller than its frame says so by marking what it drew
 * (`EMBED_EXTENT_ATTRIBUTE`). It marks it twice over, because the host asks two different questions:
 *
 * - **Where does your chrome end**, so that mine does not land on top of it. That is the *outer*
 *   mark, grips and all, and it is where the ⋯ button stands beside.
 * - **What would a reader draw a line around.** That is the `"content"` mark — a table's grid without
 *   the strip of column grips over it or the column of row grips beside it, neither of which is even
 *   visible until the pointer is on them — and it is what the selection ring traces. Several elements
 *   may carry it; the union is the region, which is how a table marks two opposite corner cells.
 *
 * Measured through both shadow roots, which a stylesheet could not do, and published as custom
 * properties. Anything that marks nothing — a document, a drawing, a PDF, all of which fill the width
 * — keeps the frame's own edges, which is what the properties fall back to.
 *
 * Every inset is clamped at zero, because a table *wider* than the page is scrolled inside its own
 * box: its edges are then off the side of the pane, and chrome that followed them there would be
 * chrome nobody can reach.
 *
 * ## Beside is a claim about two axes, and neither of them held
 *
 * "The ⋯ stands beside what was drawn" needs somewhere to stand and a height to stand at, and both
 * were assumed. The two containers that are not cards each broke a different half:
 *
 * - **A container as wide as the frame has no beside.** The inset clamped to zero and the button came
 *   to rest *on* the container — for a full-width table, on the strip its column grips live in and
 *   ten pixels into the header row. So a container that marks its extent is given a **lane**: the
 *   wrapper keeps `--cm-note-embed-menu-lane` of padding on its trailing edge, the card is that much
 *   narrower than the frame, and the space beside is space that exists.
 *
 *   Unconditionally, and that is the point. Reserving it only when a container turned out to be too
 *   wide is a measurement that changes what it measured: the lane makes the card narrower, a table
 *   that just fitted stops fitting, and the answer flips on every pass. A rule with no "if" in it
 *   cannot oscillate — and it costs the narrow case nothing visible, because a container that marks
 *   an extent is one that is drawing narrower than its frame already.
 * - **A container shorter than the button has no corner.** The height used to be the constant
 *   `0.9rem`, a corner gap below the top of the frame, which is right for a card and only for a card.
 *   A one-line citation is 21px tall and the button is 24: inset a further 6.4 from the top, it hung a
 *   third of its height below the line it belongs to. A box too short to hold the button centres it
 *   instead — the same shape of reasoning as `CARD_GRIP` above, and by the same argument it changes
 *   nothing that was already right, since every card clears the threshold.
 */
/** `0.4rem`, the inset `.cm-note-embed-menu` keeps from the frame's corner on its own. */
const CORNER_GAP = 6.4;
/** The air between the container's own edge and the button, when there is room to stand beside it. */
const GAP_BESIDE = 6;

const CONTENT_EXTENT = `[${EMBED_EXTENT_ATTRIBUTE}="content"]`;
const OUTER_EXTENT = `[${EMBED_EXTENT_ATTRIBUTE}]:not(${CONTENT_EXTENT})`;

interface Box {
    top: number;
    right: number;
    bottom: number;
    left: number;
}

/**
 * What is marked, clipped to the box it was drawn in.
 *
 * A container can be **wider than the card it is in** — a table whose narrowest column is an unbreakable
 * id cannot shrink past it, so at a card narrowed to 215px the grid is still 819 and scrolls inside its
 * own scroller. Its cells are then laid out at coordinates a hundred pixels beyond the card's edge:
 * real rectangles, and every one of them behind the clip. Chrome placed against those is chrome
 * floating in the middle of the page beside a table that visibly ends somewhere else — the resize
 * handle a hand's width out into the prose, and the ring around a rectangle containing nothing.
 *
 * So the intersection, not the union: the visible edge of the thing is the answer to every question
 * this file asks, and past the card there is nothing to point at.
 */
function clipTo(box: Box, card: Box): Box {
    return {
        top: Math.max(box.top, card.top),
        right: Math.min(box.right, card.right),
        bottom: Math.min(box.bottom, card.bottom),
        left: Math.max(box.left, card.left)
    };
}

/** The element a node is drawn inside, stepping out of a shadow root to its host. */
function drawnInside(node: Element): Element | null {
    if (node.parentElement) {
        return node.parentElement;
    }
    const parent = node.parentNode;
    return parent instanceof ShadowRoot ? parent.host : null;
}

/**
 * An element's box, cut by every scroller between it and the card.
 *
 * `clipTo` alone is the card's edge, and that stopped being enough when the card was no longer the
 * only thing that clips: a table's grid scrolls inside a frame that is *narrower* than the card,
 * because the gutter its row grips stand in is beside the scroller rather than in it. Clipped to the
 * card, the ring around a table wider than its frame took in the gutter, and the grid then scrolled to
 * rest a grip's width inside its own outline. What is visible of a cell is what every scroller around
 * it lets through, so each one is asked — per axis, since a scroller that clips sideways and lets the
 * page run on downwards does not cut the top or the bottom of anything.
 *
 * Only up to the card, and not past it: the editor's own scroller clips a card scrolled half out of
 * the page, and insets taken from that would put the ring in the wrong place the moment it scrolls
 * back. The card itself is `clipTo`'s business, as it always was.
 */
function visibleBox(element: Element, card: Element): Box {
    const rect = element.getBoundingClientRect();
    let box: Box = { top: rect.top, right: rect.right, bottom: rect.bottom, left: rect.left };
    for (let around = drawnInside(element); around && around !== card; around = drawnInside(around)) {
        const style = getComputedStyle(around);
        const sideways = style.overflowX !== "visible";
        const downwards = style.overflowY !== "visible";
        if (!sideways && !downwards) {
            continue;
        }
        const edge = around.getBoundingClientRect();
        box = {
            top: downwards ? Math.max(box.top, edge.top) : box.top,
            right: sideways ? Math.min(box.right, edge.right) : box.right,
            bottom: downwards ? Math.min(box.bottom, edge.bottom) : box.bottom,
            left: sideways ? Math.max(box.left, edge.left) : box.left
        };
    }
    return box;
}

/**
 * The union of everything marked with this selector, as much of each as its scrollers let through, or
 * null if nothing marked is on screen.
 */
function markedBox(card: HTMLElement, selector: string): Box | null {
    let box: Box | null = null;
    for (const element of findAllMarked(card.shadowRoot ?? card, selector)) {
        if (element.getBoundingClientRect().width === 0) {
            continue;
        }
        const rect = visibleBox(element, card);
        box = box
            ? {
                  top: Math.min(box.top, rect.top),
                  right: Math.max(box.right, rect.right),
                  bottom: Math.max(box.bottom, rect.bottom),
                  left: Math.min(box.left, rect.left)
              }
            : rect;
    }
    return box;
}

/** @returns the box the container drew in, which is the card's own when it marked nothing. */
export function traceExtent(wrapper: HTMLElement, host: HTMLElement, box: DOMRect): Box {
    const inset = (value: number): string => `${Math.max(0, value)}px`;
    /*
     * The card's own edge, which since embeds stopped being full width by default is not the frame's.
     *
     * It is the baseline every measurement below falls back to. A card capped at the embed measure
     * inside a wider document leaves real estate on its right, and everything the editor draws against
     * the *frame* was out in it: the ring around a rectangle of nothing, the ⋯ button a hand's width
     * from the thing whose menu it opens.
     */
    const card = host.getBoundingClientRect();
    // Clipped to the card, because a container may be wider than the box it was given and then the
    // part of it past the edge is scrolled away — see `clipTo`.
    const mark = (selector: string): Box | null => {
        const found = markedBox(host, selector);
        return found && clipTo(found, card);
    };
    const outer = mark(OUTER_EXTENT);
    // A container that marks only one of the two means the same thing by both.
    const marked = mark(CONTENT_EXTENT) ?? outer;
    const drawn = marked ?? card;
    wrapper.style.setProperty("--cm-note-embed-drawn-top", inset(drawn.top - box.top));
    wrapper.style.setProperty("--cm-note-embed-drawn-right", inset(box.right - drawn.right));
    wrapper.style.setProperty("--cm-note-embed-drawn-bottom", inset(box.bottom - drawn.bottom));
    wrapper.style.setProperty("--cm-note-embed-drawn-left", inset(drawn.left - box.left));

    const menu = wrapper.querySelector<HTMLElement>(".cm-note-embed-menu");
    if (!menu) {
        return drawn;
    }
    // Where the ⋯ button stands, as insets from the frame the stylesheet positions it against.
    //
    // Marked, it goes *beside* what was drawn rather than on top of it: the last column of a table has
    // a header and a grip of its own in exactly the corner this would otherwise cover. The corner gap
    // is part of the sum, since without subtracting it the button lands flush against the grid.
    //
    // Unmarked, it goes in the card's own top-right corner, which is where every other card in the
    // product keeps its menu — and the card's corner, not the frame's, since the two parted company
    // when embeds stopped being full width.
    const chrome = outer ?? marked;
    const stand = chrome ?? card;
    const button = menu.getBoundingClientRect();
    // The lane, and only for a container that said where it stops. An unmarked one fills the frame by
    // definition — narrowing it to make room would be taking width from a PDF to stand beside it.
    wrapper.style.setProperty(
        "--cm-note-embed-menu-lane",
        chrome ? `${GAP_BESIDE + button.width + CORNER_GAP}px` : "0px"
    );
    wrapper.style.setProperty(
        "--cm-note-embed-inset",
        inset(chrome ? box.right - chrome.right - GAP_BESIDE - button.width - CORNER_GAP : box.right - card.right)
    );
    wrapper.style.setProperty("--cm-note-embed-menu-top", `${stand.top - box.top + descent(stand, button.height)}px`);
    return drawn;
}

/**
 * How far below the top of the box the button starts: the corner gap, or centred when the box is too
 * short to hold both.
 *
 * The threshold is the only number here that means anything — a box that can hold the gap and the
 * button keeps the corner it always had, and every card can. What cannot is a citation, two lines of a
 * bibliography with no border at all; centring is what puts the button level with the text instead of
 * a third of its height below it.
 */
function descent(box: Box, height: number): number {
    const room = box.bottom - box.top;
    return room >= CORNER_GAP + height ? CORNER_GAP : (room - height) / 2;
}

/**
 * The box the ⋯ stands beside, asked again on a click.
 *
 * The same answer `traceExtent` computes and for the same reason, recomputed rather than read back:
 * what it publishes are insets from the wrapper, and a click has viewport coordinates. Null for a
 * container that marked nothing, which is the honest answer — an unmarked container fills its frame,
 * so it has no beside.
 */
export function chromeBox(host: HTMLElement): Box | null {
    const found = markedBox(host, OUTER_EXTENT) ?? markedBox(host, CONTENT_EXTENT);
    return found && clipTo(found, host.getBoundingClientRect());
}
