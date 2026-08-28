import { describe, expect, it, vi } from "vitest";

/**
 * A block of a page is a result named after the page (ADR 0084), and a list holds one row per place.
 *
 * The two lookups behind the rule are mocked rather than driven: `partOfPage` is a fact a plugin's
 * bundle declares and `openCapture` one the registry does, and this file is about the sentence they
 * are used to say — a table made on a page is that page's, a table filed in a folder is its own.
 */
vi.mock("@/state/plugins", () => ({
    containerTypeFor: (type: string) => (type === "table" ? { impl: { partOfPage: true } } : undefined),
    pluginContextFor: () => undefined
}));

vi.mock("@/state/container-types", () => ({
    capturesOpen: (type: string) => type === "document"
}));

const { collapseBlocks, pageOfHit } = await import("@/components/search/rows");

function hit(id: string, type: string, path: { id: string; title: string; type: string }[]) {
    return { containerId: id, type, path };
}

const home = { id: "home", title: "Home", type: "directory" };
const page = { id: "page", title: "Notes on the thing", type: "document" };

describe("what a search row is about", () => {
    it("names the page a table was made on", () => {
        expect(pageOfHit(hit("t1", "table", [home, page]))?.title).toBe("Notes on the thing");
    });

    it("leaves a table filed in a folder as itself", () => {
        expect(pageOfHit(hit("t1", "table", [home]))).toBeUndefined();
    });

    it("leaves a type that is not part of a page alone", () => {
        expect(pageOfHit(hit("d1", "excalidraw", [home, page]))).toBeUndefined();
    });

    it("says nothing in the page's own panel, where every row would be the page", () => {
        expect(pageOfHit(hit("t1", "table", [home, page]), "page")).toBeUndefined();
    });
});

describe("one row per place", () => {
    it("drops the page's own hit when a block of it came first", () => {
        const rows = collapseBlocks([hit("t1", "table", [home, page]), hit("page", "document", [home])]);
        expect(rows.map((row) => row.containerId)).toEqual(["t1"]);
    });

    it("drops a second block of the same page", () => {
        const rows = collapseBlocks([hit("t1", "table", [home, page]), hit("t2", "table", [home, page])]);
        expect(rows.map((row) => row.containerId)).toEqual(["t1"]);
    });

    it("keeps blocks of different pages, and everything that is its own place", () => {
        const other = { id: "other", title: "Another page", type: "document" };
        const rows = collapseBlocks([
            hit("t1", "table", [home, page]),
            hit("t2", "table", [home, other]),
            hit("d1", "excalidraw", [home, page])
        ]);
        expect(rows.map((row) => row.containerId)).toEqual(["t1", "t2", "d1"]);
    });
});
