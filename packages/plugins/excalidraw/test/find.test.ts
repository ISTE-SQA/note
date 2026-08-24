import { findInScene, isElementLocator } from "../src/lib/find.js";
import type { StoredElement } from "../src/lib/scene.js";
import { describe, expect, it } from "vitest";

/**
 * `Ctrl+F` on a canvas (ADR 0059).
 *
 * A drawing is the container where "it matched" is least actionable: the words are somewhere in two
 * dimensions and quite possibly outside the viewport. What is tested here is that a hit names the
 * element it is on and carries its id, because that is the whole of what makes the reveal possible.
 */

let version = 0;

function element(partial: Partial<StoredElement> & { id: string }): StoredElement {
    version += 1;
    return { version, versionNonce: version, type: "text", ...partial };
}

const container = { id: "d1", type: "excalidraw", icon: null };

function hits(elements: StoredElement[], query: string) {
    return [...findInScene(elements, query, container)];
}

describe("finding on a canvas", () => {
    it("names a hit by the words on the element it is on", () => {
        const found = hits([element({ id: "e1", text: "Drain the replica first" })], "replica");

        expect(found).toHaveLength(1);
        expect(found[0]!.title).toBe("Drain the replica first");
        expect(found[0]!.snippet).toBe("Drain the <mark>replica</mark> first");
        expect(found[0]!.locator).toEqual({ elementId: "e1" });
    });

    it("names a frame as a frame, because its name is a label somebody gave a region", () => {
        const found = hits([element({ id: "f1", type: "frame", name: "Backend services" })], "backend");

        expect(found[0]!.title).toBe("Frame “Backend services”");
    });

    it("finds the same word twice on one element, with different quotations", () => {
        const found = hits([element({ id: "e1", text: "ops today, ops tomorrow" })], "ops");

        // Two places a reader might mean. The reveal takes them to the same element, and the snippets
        // are what tell them apart.
        expect(found).toHaveLength(2);
        expect(found.map((hit) => hit.snippet)).toEqual([
            "<mark>ops</mark> today, ops tomorrow",
            "ops today, <mark>ops</mark> tomorrow"
        ]);
        expect(new Set(found.map((hit) => hit.id)).size).toBe(2);
    });

    it("skips an element that has been deleted", () => {
        const found = hits(
            [
                element({ id: "gone", text: "the old plan", isDeleted: true }),
                element({ id: "here", text: "the new plan" })
            ],
            "plan"
        );

        expect(found.map((hit) => hit.locator)).toEqual([{ elementId: "here" }]);
    });

    it("keeps the scene's own order", () => {
        const found = hits([element({ id: "a", text: "step one" }), element({ id: "b", text: "step two" })], "step");

        expect(found.map((hit) => (hit.locator as { elementId: string }).elementId)).toEqual(["a", "b"]);
    });

    it("has nothing to say about geometry", () => {
        // A rectangle with no words in it is not a search result, however much of the canvas it covers.
        expect(hits([element({ id: "r1", type: "rectangle" })], "rect")).toEqual([]);
    });

    it("has nothing to say about an empty query", () => {
        expect(hits([element({ id: "e1", text: "anything" })], "")).toEqual([]);
    });

    it("clips a long line rather than putting a paragraph in the list", () => {
        const long = `${"the deploy checklist ".repeat(10)}rollback`;
        const found = hits([element({ id: "e1", text: long })], "rollback");

        expect(found[0]!.title.length).toBeLessThanOrEqual(60);
        expect(found[0]!.title.endsWith("…")).toBe(true);
    });

    it("recognises its own locator and nothing else", () => {
        expect(isElementLocator({ elementId: "e1" })).toBe(true);
        expect(isElementLocator({ from: 0, to: 3 })).toBe(false);
        expect(isElementLocator(undefined)).toBe(false);
    });
});
