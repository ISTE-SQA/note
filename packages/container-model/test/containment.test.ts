import { describe, expect, it } from "vitest";
import { placementAllowed, type Placement } from "../src/containment.js";

/**
 * Where a container may live (Note.md §2.3), as the one function three callers ask.
 *
 * The rule was written out three times before ADR 0037 — in the server's registry, in the shell's
 * type cache, and nowhere at all in the workflow planner, which is why a workflow could only discover
 * a bad placement by failing. What is asserted here is the rule itself; the three callers are tested
 * where they live, against the behaviour they add on top (a `loaded` guard, an HTTP refusal, a red
 * line under a box).
 */

const type = (name: string, creatableIn: string[], contains: string[]): Placement => ({
    type: name,
    describes: { creatableIn, contains }
});

const directory = type("directory", ["directory"], ["*"]);
const document = type("document", ["directory"], ["document", "table"]);
const table = type("table", ["directory", "document"], []);
const event = type("calendar-event", ["calendar"], []);

describe("both halves of the rule", () => {
    it("allows a placement both ends agree to", () => {
        expect(placementAllowed(document, directory)).toBe(true);
        expect(placementAllowed(table, document)).toBe(true);
    });

    it("refuses one the child does not go in", () => {
        expect(placementAllowed(event, directory)).toBe(false);
    });

    it("refuses one the parent will not take, even where the child would go", () => {
        // A table says it goes in a directory *or* a document; a document takes documents and tables.
        // A document inside a document is refused by the parent's half alone.
        expect(placementAllowed(document, document)).toBe(false);
    });

    it("reads `*` as anywhere on the left and anything on the right", () => {
        expect(placementAllowed(type("link", ["*"], []), document)).toBe(false);
        expect(placementAllowed(type("link", ["*"], []), directory)).toBe(true);
    });
});

describe("a type nothing describes", () => {
    /**
     * The case that keeps a tree with a disabled plugin in it usable. The type's *name* is still on
     * the row and the other end's rule is still applied to it — what is missing is only its own half.
     */
    it("permits its own half of the rule", () => {
        const unknown: Placement = { type: "mystery" };
        // The parent takes anything, so this is the child's half being skipped rather than passed.
        expect(placementAllowed(unknown, directory)).toBe(true);
        // ...and the parent's half is still applied to the unknown child's *name*.
        expect(placementAllowed(unknown, document)).toBe(false);
    });

    it("permits the parent's half when the parent is the undescribed one", () => {
        const unknown: Placement = { type: "mystery" };
        expect(placementAllowed(document, unknown)).toBe(false);
        expect(placementAllowed(type("anywhere", ["*"], []), unknown)).toBe(true);
    });
});
