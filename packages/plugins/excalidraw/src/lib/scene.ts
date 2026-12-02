import type { LoroDoc } from "loro-crdt";

/**
 * The `excalidraw@1` CRDT layout, and every read and write of it.
 *
 * ## The shape
 *
 * ```
 * elements : Map<elementId, Element>   // the serialised Excalidraw element, as a plain value
 * files    : Map<fileId, { blobId, mimeType }>
 * scene    : Map{ background }
 * ```
 *
 * ## Why the elements are one map keyed by id
 *
 * The shape fits in a line — an element-level Loro map keyed by id, holding the serialised element and
 * its `version`/`versionNonce` — and every part of that line is load bearing.
 *
 * A drawing is a *set* of independent things, not a sequence: two people drawing at the same time are
 * almost always touching different elements, and keying by id means those two edits never meet. A list
 * would make them meet constantly, because moving one rectangle would be a delete and an insert in a
 * list two peers are both reordering. Excalidraw already solved ordering without a list: since 0.17
 * every element carries a **fractional index**, so where an element sits in the z-order is a property
 * of the element, and inserting between two others is a write to one key.
 *
 * The value is the whole serialised element rather than a nested map of its fields, and that is the
 * other half. Loro would happily merge two concurrent edits of one element field by field — and the
 * result would be a shape nobody drew: one peer's width with another's height, a line with this one's
 * points and that one's bounding box. Excalidraw's own answer is the pair it stamps on every mutation
 * (`version`, `versionNonce`), which picks one *whole* element deterministically; the binding hands
 * both versions to `reconcileElements` and lets it decide. So the CRDT's job here is to deliver every
 * peer the same set of candidate elements, and the tie-break is Excalidraw's.
 *
 * ## Tombstones stay
 *
 * A deleted element is not removed from the map: Excalidraw marks it `isDeleted` and bumps its
 * version, and that record is what stops a peer who was offline from resurrecting it. It is also what
 * makes undo work. They accumulate — a drawing that has been worked on for a year carries every
 * rectangle ever drawn in it — and the answer, when there is one, is a compaction pass that drops
 * tombstones older than every peer's snapshot. There is no such pass yet, and one is not worth writing
 * before a real drawing gets slow.
 */

/** The fields of an Excalidraw element this layer cares about. The rest travels as-is. */
export interface StoredElement {
    id: string;
    version: number;
    versionNonce: number;
    /** Fractional index — Excalidraw's own z-ordering, a plain string compare (0.17+). */
    index?: string;
    isDeleted?: boolean;
    type?: string;
    text?: string;
    name?: string;
    link?: string | null;
    [field: string]: unknown;
}

/** An image on the canvas: the bytes are a platform blob, never base64 in the document. */
export interface StoredFile {
    blobId: string;
    mimeType: string;
}

/** What `DrawingPreview` asks `exportScene` for, and what {@link sceneBounds} therefore adds. */
export const EXPORT_PADDING = 8;

const ELEMENTS = "elements";
const FILES = "files";
const SCENE = "scene";

/**
 * The identity of one *version* of an element, as a string to compare.
 *
 * Both halves matter: `version` counts mutations and `versionNonce` is re-rolled with each of them, so
 * two peers that have made the same number of edits to one element still differ here. It is what the
 * writer diffs against to answer "is this element the one I already stored?" without comparing whole
 * objects on every pointer move.
 */
export function stamp(element: Pick<StoredElement, "version" | "versionNonce">): string {
    return `${element.version}.${element.versionNonce}`;
}

/**
 * How big the scene is, in its own coordinates — the box a picture of it will have.
 *
 * Here so that a preview can **reserve the right space before it draws anything**. Rendering one
 * costs a dynamic import of the whole Excalidraw bundle, the blobs of every image on the canvas, and
 * an SVG export; until that lands the card has no content and collapses to nothing, and then jumps to
 * its full height when it arrives. In a chat that is a wall of empty boxes that pop, one after
 * another, as a room opens — which is what "a flash of unstyled whatever, and not even static" was
 * describing. The scene itself answers the question for free: every element carries its own position
 * and size, and the union of them is what the export is a picture of.
 *
 * Rotation is ignored, and deliberately: `angle` turns an element inside its own box, so a rotated
 * rectangle can stick out of the union by a few pixels. Being a few pixels out on a box that is about
 * to be replaced by the real drawing is not worth the trigonometry — the frame is sized by aspect
 * ratio, not pinned to the pixel.
 *
 * `undefined` when there is nothing to measure, which is an empty canvas: it has its own message.
 */
export function sceneBounds(elements: StoredElement[]): { width: number; height: number } | undefined {
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    for (const element of elements) {
        if (element.isDeleted) {
            continue;
        }
        const x = Number(element.x);
        const y = Number(element.y);
        const width = Number(element.width);
        const height = Number(element.height);
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)) {
            continue;
        }
        left = Math.min(left, x, x + width);
        top = Math.min(top, y, y + height);
        right = Math.max(right, x, x + width);
        bottom = Math.max(bottom, y, y + height);
    }
    if (!Number.isFinite(left) || right <= left || bottom <= top) {
        return undefined;
    }
    // The same padding `exportScene` is asked for, on all four sides, so this is the box the picture
    // will actually have rather than the box the drawing occupies inside it.
    const padding = 2 * EXPORT_PADDING;
    return { width: right - left + padding, height: bottom - top + padding };
}

/**
 * Every element in the document, tombstones included, in z-order.
 *
 * Sorted by fractional index rather than left in map order, because a Loro map has no order to speak
 * of and Excalidraw draws the array back to front. An element with no index sorts last — it can only
 * come from a scene written by a version older than fractional indices, and putting it on top is the
 * least surprising place for it.
 *
 * The comparison is by code unit and deliberately not `localeCompare`: a fractional index is a string
 * of ASCII whose *bytes* are the order, and a locale-aware compare sorts `a` before `Z`, which is the
 * opposite of what generated it.
 */
export function readElements(doc: LoroDoc): StoredElement[] {
    const stored = doc.getMap(ELEMENTS).toJSON() as Record<string, StoredElement>;
    const last = "￿";
    return Object.values(stored)
        .map(complete)
        .sort((a, b) => {
            const left = a.index ?? last;
            const right = b.index ?? last;
            return left < right ? -1 : left > right ? 1 : 0;
        });
}

/**
 * What every element has, whatever kind it is, and whatever wrote it.
 *
 * A repair on the way in rather than a schema: a drawing is a record of what people drew, and an
 * element that reached the document missing half of itself has to be made whole where it is read, not
 * argued with. The case that made this necessary is in `embeds.ts` — Excalidraw builds an `embeddable`
 * from a skeleton without filling anything in, so containers dropped on a canvas were stored as five
 * fields, and hit-testing (`isTransparent(element.backgroundColor)`) threw on every pointer move near
 * one. That is fixed where they are made; this is what un-breaks the drawings that already have them.
 *
 * The values are Excalidraw's own defaults for a new element.
 */
const ELEMENT_DEFAULTS = {
    angle: 0,
    strokeColor: "#1e1e1e",
    backgroundColor: "transparent",
    fillStyle: "solid",
    strokeWidth: 2,
    strokeStyle: "solid",
    roughness: 1,
    opacity: 100,
    groupIds: [],
    frameId: null,
    roundness: null,
    isDeleted: false,
    boundElements: null,
    updated: 1,
    link: null,
    locked: false
} as const;

function complete(element: StoredElement): StoredElement {
    // The common case is an element with everything, and it should cost one property read.
    return element.backgroundColor === undefined ? { ...ELEMENT_DEFAULTS, ...element } : element;
}

/** The stored version of every element, without materialising the elements themselves. */
export function readStamps(doc: LoroDoc): Map<string, string> {
    const stored = doc.getMap(ELEMENTS).toJSON() as Record<string, StoredElement>;
    return new Map(Object.entries(stored).map(([id, element]) => [id, stamp(element)]));
}

/**
 * Stores the elements whose version differs from what `known` says is in the document, and updates
 * `known` to match. Returns how many were written, which is what the caller logs and what the tests
 * assert on: the interesting property of this function is how often it writes *nothing*.
 *
 * Excalidraw's `onChange` fires on every pointer move with the whole scene, so this is the hot path of
 * the plugin. The diff is a string compare per element against a map in memory — no reads of the CRDT,
 * no deep equality, and no write at all for the elements the pointer is not on.
 *
 * ## `unfinished`, and why a growing element is not written until it stops growing
 *
 * A `LoroMap` key is a last-write-wins register whose op carries the **whole value**, and the log is
 * append-only. That is fine for every element whose size is fixed — a rectangle being dragged is the
 * same twelve fields at a new x and y, twenty times a second, and the log grows linearly.
 *
 * It is not fine for an element that is *being drawn*. A freedraw stroke accumulates points as the
 * pointer moves, so writing it every 200ms writes 1, then 2, then 3 … copies of the same growing
 * array: `Σ k·pointSize`, quadratic in the length of the stroke. Measured, a stroke held for 20
 * seconds costs **1198 KB** of updates and 139 KB of permanent snapshot, against 33 KB and 46 KB if
 * the points were written once. At 2 seconds it is 14 KB against 3 KB — small, and the same shape.
 *
 * Splitting `points` into a container of its own is the fix everywhere else and is wrong here: the
 * whole point of storing an element as one plain value is that `reconcileElements` picks one *whole*
 * element by `version`/`versionNonce`, and a separately-merging points list would produce a stroke
 * that is half one peer's and half another's — the exact shape the header refuses.
 *
 * So the element under the pointer is skipped instead, and written once when the gesture ends. The
 * caller passes `appState.newElement.id`, which Excalidraw sets on pointer down and clears on pointer
 * up, and calls {@link writeElements} again with no exclusion from its `onPointerUp` handler.
 *
 * **That is a decision about the log, not about what a colleague sees.** Watching a stroke appear only
 * when it is finished is what this looked like from the other side, and it is fixed where it belongs —
 * the growing element is published on the `presence` channel, which is relayed and never persisted,
 * so nothing here changes and nobody waits. `presence.ts` carries it and `binding.ts` merges it;
 * this function's only part is that a *borrowed* element is in the scene and must never be written to
 * the document, which is why `skip` is a set rather than the one id it used to be.
 *
 * A multi-point line placed by clicking (`appState.multiElement`) is deliberately **not** excluded: it
 * grows by one point per click rather than per frame, so there is nothing to amplify, and hiding it
 * until the double-click that ends it would be a real loss for whoever is watching.
 */
export function writeElements(
    doc: LoroDoc,
    elements: readonly StoredElement[],
    known: Map<string, string>,
    skip?: ReadonlySet<string> | undefined
): number {
    const map = doc.getMap(ELEMENTS);
    let written = 0;
    for (const element of elements) {
        if (skip?.has(element.id)) {
            // Deliberately without touching `known`: the write that lands when the stroke ends has to
            // still see it as changed.
            continue;
        }
        const current = stamp(element);
        if (known.get(element.id) === current) {
            continue;
        }
        map.set(element.id, element as unknown as Record<string, unknown>);
        known.set(element.id, current);
        written += 1;
    }
    return written;
}

/**
 * Records elements as already stored, without writing them.
 *
 * Called with what arrived from another peer, immediately before it is handed to the editor. Without
 * it the `onChange` that the editor fires in response would look like a local edit of every element
 * that just came in, and each peer would write the other's work straight back — an echo that never
 * settles because each round bumps nothing and therefore never converges to "no change".
 */
export function rememberElements(elements: readonly StoredElement[], known: Map<string, string>): void {
    for (const element of elements) {
        known.set(element.id, stamp(element));
    }
}

/** The images on the canvas, by Excalidraw's own file id. */
export function readFiles(doc: LoroDoc): Record<string, StoredFile> {
    return doc.getMap(FILES).toJSON() as Record<string, StoredFile>;
}

/** Stores a picture's record under its file id. */
export function writeFile(doc: LoroDoc, fileId: string, file: StoredFile): void {
    doc.getMap(FILES).set(fileId, { ...file });
}

/**
 * A canvas of no colour of its own: the pane's surface shows through, so a drawing is the colour of
 * the product around it and follows the theme. It is what a drawing nobody has chosen a colour for
 * has, and Excalidraw's own word for it — the value its renderer treats as "do not fill".
 */
export const TRANSPARENT = "transparent";

/**
 * What the canvas colour can be chosen from, in the order it is offered (`react/CanvasBackground.tsx`
 * explains why these and not Excalidraw's own five). Tints rather than papers: the dark theme inverts
 * the canvas, and a colour that is nearly white inverts to a colour that is nearly black.
 */
export const CANVAS_PICKS: readonly { colour: string; label: string }[] = [
    { colour: TRANSPARENT, label: "Match the theme" },
    { colour: "#ffffff", label: "Paper" },
    { colour: "#ffec99", label: "Yellow" },
    { colour: "#ffd8a8", label: "Orange" },
    { colour: "#d3f9d8", label: "Green" },
    { colour: "#d0ebff", label: "Blue" }
];

/**
 * The canvas colour, which is a property of the drawing rather than of whoever is looking at it —
 * unlike the scroll position, the zoom, the selection and the current tool, none of which are in the
 * document at all.
 */
export function readBackground(doc: LoroDoc): string | undefined {
    const value = doc.getMap(SCENE).get("background");
    return typeof value === "string" ? value : undefined;
}

/** Sets the canvas colour, writing only when it changed. */
export function writeBackground(doc: LoroDoc, colour: string): void {
    if (readBackground(doc) !== colour) {
        doc.getMap(SCENE).set("background", colour);
    }
}

/** Whether anything has ever been drawn here — used to decide whether to fit the view on open. */
export function isEmpty(doc: LoroDoc): boolean {
    return doc.getMap(ELEMENTS).size === 0;
}

/**
 * The text projection: what the search index and the agent see of a drawing.
 *
 * Everything written on the canvas, in z-order, one line each — text elements, the labels bound to
 * shapes (which are text elements of their own) and frame names. Shapes without words contribute
 * nothing, which is the honest answer: "rectangle at 40,120" is noise in a search result, and a
 * diagram whose boxes are unlabelled genuinely has no text in it.
 */
export function sceneToText(elements: readonly StoredElement[]): string {
    const lines: string[] = [];
    for (const element of elements) {
        if (element.isDeleted) {
            continue;
        }
        const text = typeof element.text === "string" ? element.text.trim() : "";
        const name = typeof element.name === "string" ? element.name.trim() : "";
        const line = text || name;
        if (line) {
            lines.push(line);
        }
    }
    return lines.join("\n");
}
