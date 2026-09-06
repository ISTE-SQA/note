import {
    EXPORT_PADDING,
    isEmpty,
    readBackground,
    readElements,
    readFiles,
    readStamps,
    rememberElements,
    sceneBounds,
    sceneToText,
    stamp,
    writeBackground,
    writeElements,
    writeFile,
    type StoredElement
} from "../src/lib/scene.js";
import { LoroDoc } from "loro-crdt";
import { describe, expect, it } from "vitest";

/**
 * The `excalidraw@1` schema.
 *
 * What is worth testing here is the layer this plugin actually wrote. Which of two concurrent
 * versions of one rectangle wins is Excalidraw's rule and Excalidraw's code (`reconcileElements`, see
 * `src/binding.ts`); what is ours is that the document delivers both peers the *same candidates* — and
 * that the writer stays quiet when nothing changed, because it is called on every pointer move.
 */

let nonce = 1;

function element(id: string, fields: Partial<StoredElement> = {}): StoredElement {
    return { id, type: "rectangle", version: 1, versionNonce: (nonce += 7), index: "a0", ...fields };
}

/** One peer's document, plus the diff bookkeeping the binding keeps beside it. */
function peer(): { doc: LoroDoc; known: Map<string, string> } {
    return { doc: new LoroDoc(), known: new Map() };
}

function sync(from: LoroDoc, to: LoroDoc): void {
    to.import(from.export({ mode: "update" }));
}

describe("the excalidraw scene", () => {
    /**
     * The one rule that keeps somebody else's unfinished stroke out of everybody's history.
     *
     * Two kinds of element are on the canvas and in no document, and they arrive here as one set: the
     * element this peer is dragging out right now, and every element a *peer* is dragging out, which
     * is on this canvas because it came over the presence channel so that a stroke can be watched
     * while it is drawn (`presence.ts`). Writing either would put a growing array in the log — and
     * writing a peer's would additionally persist, on their behalf, something they may never finish.
     */
    it("writes neither the element under this pointer nor one borrowed from a peer", () => {
        const { doc, known } = peer();
        const mine = element("mine");
        const theirs = element("theirs");
        const settled = element("settled");

        expect(writeElements(doc, [mine, theirs, settled], known, new Set(["mine", "theirs"]))).toBe(1);
        expect(readElements(doc).map((stored) => stored.id)).toEqual(["settled"]);

        // And neither is remembered as stored, so the write that lands when a gesture ends still sees
        // it as changed. That is the half a `continue` in the wrong place would quietly break.
        expect(known.has("mine")).toBe(false);
        expect(known.has("theirs")).toBe(false);

        expect(writeElements(doc, [mine, theirs, settled], known)).toBe(2);
        expect(
            readElements(doc)
                .map((stored) => stored.id)
                .sort()
        ).toEqual(["mine", "settled", "theirs"]);
    });

    it("stores an element and reads it back whole", () => {
        const { doc, known } = peer();
        writeElements(doc, [element("a", { x: 12, y: -4, points: [[0, 0]] })], known);

        expect(readElements(doc)).toEqual([expect.objectContaining({ id: "a", x: 12, y: -4, points: [[0, 0]] })]);
    });

    /**
     * The half-elements. Excalidraw builds an `embeddable` from a skeleton without filling anything
     * in, so containers dropped on a canvas were stored as the five fields the drop knew about — and
     * hit-testing asks `isTransparent(element.backgroundColor)` about everything under the pointer,
     * which threw on every mouse move near one. Made whole where they are read, so the drawings that
     * already have them work again.
     */
    it("fills in what a half-written element is missing, and leaves a whole one alone", () => {
        const { doc, known } = peer();
        const whole = element("whole", { backgroundColor: "#ffec99", strokeWidth: 4, locked: true });
        writeElements(doc, [whole, element("dropped", { type: "embeddable", x: 1, y: 2 })], known);

        const [dropped, kept] = readElements(doc).sort((left, right) => left.id.localeCompare(right.id));
        expect(dropped).toMatchObject({ id: "dropped", type: "embeddable", backgroundColor: "transparent", angle: 0 });
        expect(kept).toEqual(whole);
    });

    it("writes only the elements whose version changed", () => {
        const { doc, known } = peer();
        const first = element("a");
        const second = element("b");
        expect(writeElements(doc, [first, second], known)).toBe(2);

        // The same scene again: the pointer moved, nothing was edited.
        expect(writeElements(doc, [first, second], known)).toBe(0);

        const moved = { ...first, version: 2, versionNonce: 99, x: 40 };
        expect(writeElements(doc, [moved, second], known)).toBe(1);
        expect(readStamps(doc).get("a")).toBe(stamp(moved));
    });

    it("does not write back what another peer just sent", () => {
        const { doc, known } = peer();
        const arrived = [element("a", { version: 3 })];
        rememberElements(arrived, known);

        expect(writeElements(doc, arrived, known)).toBe(0);
    });

    it("keeps a deleted element as a tombstone", () => {
        const { doc, known } = peer();
        writeElements(doc, [element("a")], known);
        writeElements(doc, [element("a", { version: 2, isDeleted: true })], known);

        expect(readElements(doc)).toEqual([expect.objectContaining({ id: "a", isDeleted: true })]);
    });

    it("orders by fractional index, by code unit", () => {
        const { doc, known } = peer();
        // `Z` sorts before `a` by code unit and after it in most locales. Excalidraw generates both.
        writeElements(doc, [element("late", { index: "a1" }), element("early", { index: "Z9" })], known);

        expect(readElements(doc).map((item) => item.id)).toEqual(["early", "late"]);
    });

    it("gives two peers drawing at once the same set of elements", () => {
        const left = peer();
        const right = peer();

        writeElements(left.doc, [element("shared")], left.known);
        sync(left.doc, right.doc);
        rememberElements(readElements(right.doc), right.known);

        // Both draw something of their own, and both move the shared rectangle, without hearing from
        // the other first. Loro picks one version of `shared`; what matters is that they agree.
        writeElements(left.doc, [element("left-only"), element("shared", { version: 2, x: 10 })], left.known);
        writeElements(right.doc, [element("right-only"), element("shared", { version: 2, x: 90 })], right.known);

        sync(left.doc, right.doc);
        sync(right.doc, left.doc);

        expect(readElements(left.doc)).toEqual(readElements(right.doc));
        expect(
            readElements(left.doc)
                .map((item) => item.id)
                .sort()
        ).toEqual(["left-only", "right-only", "shared"]);
    });

    it("keeps images out of the document and their blobs in it", () => {
        const { doc } = peer();
        writeFile(doc, "file-1", { blobId: "blob-1", mimeType: "image/png" });

        expect(readFiles(doc)).toEqual({ "file-1": { blobId: "blob-1", mimeType: "image/png" } });
    });

    it("shares the canvas colour and writes it once", () => {
        const { doc } = peer();
        expect(readBackground(doc)).toBeUndefined();

        writeBackground(doc, "#121212");
        const after = doc.version();
        writeBackground(doc, "#121212");

        expect(readBackground(doc)).toBe("#121212");
        expect(doc.version().compare(after)).toBe(0);
    });

    it("is empty until something is drawn", () => {
        const { doc, known } = peer();
        expect(isEmpty(doc)).toBe(true);

        writeElements(doc, [element("a")], known);
        expect(isEmpty(doc)).toBe(false);
    });

    it("projects the words on the canvas, in z-order", () => {
        const elements = [
            element("frame", { type: "frame", name: "Ingest", index: "a0" }),
            element("label", { type: "text", text: "  Collect  ", index: "a1" }),
            element("box", { type: "rectangle", index: "a2" }),
            element("gone", { type: "text", text: "Removed", isDeleted: true, index: "a3" })
        ];

        expect(sceneToText(elements)).toBe("Ingest\nCollect");
    });
});

/**
 * How big the picture will be, answered from the scene rather than by drawing it.
 *
 * It is what lets a preview reserve its space a second before the drawing arrives, so the numbers
 * matter: a box of the wrong shape is a card that still jumps, only differently.
 */
describe("the size of a scene", () => {
    it("is the union of what is on the canvas, plus the export's own padding", () => {
        const bounds = sceneBounds([
            element("a", { x: 0, y: 0, width: 100, height: 50 }),
            element("b", { x: 150, y: 20, width: 50, height: 100 })
        ]);
        expect(bounds).toEqual({ width: 200 + 2 * EXPORT_PADDING, height: 120 + 2 * EXPORT_PADDING });
    });

    it("counts elements that start left of or above the origin", () => {
        const bounds = sceneBounds([element("a", { x: -40, y: -10, width: 20, height: 20 })]);
        expect(bounds).toEqual({ width: 20 + 2 * EXPORT_PADDING, height: 20 + 2 * EXPORT_PADDING });
    });

    it("handles a negative width, which is what dragging leftwards makes", () => {
        const bounds = sceneBounds([element("a", { x: 100, y: 100, width: -60, height: -20 })]);
        expect(bounds).toEqual({ width: 60 + 2 * EXPORT_PADDING, height: 20 + 2 * EXPORT_PADDING });
    });

    it("ignores tombstones, which are not drawn", () => {
        const bounds = sceneBounds([
            element("a", { x: 0, y: 0, width: 10, height: 10 }),
            element("b", { x: 0, y: 0, width: 900, height: 900, isDeleted: true })
        ]);
        expect(bounds).toEqual({ width: 10 + 2 * EXPORT_PADDING, height: 10 + 2 * EXPORT_PADDING });
    });

    it("ignores an element with no geometry rather than answering NaN", () => {
        const bounds = sceneBounds([
            element("a", { x: 0, y: 0, width: 30, height: 30 }),
            element("b", { x: "somewhere", y: 0, width: 10, height: 10 })
        ]);
        expect(bounds).toEqual({ width: 30 + 2 * EXPORT_PADDING, height: 30 + 2 * EXPORT_PADDING });
    });

    it("has nothing to say about an empty canvas", () => {
        expect(sceneBounds([])).toBeUndefined();
        expect(sceneBounds([element("a", { x: 5, y: 5, width: 0, height: 0 })])).toBeUndefined();
    });
});
