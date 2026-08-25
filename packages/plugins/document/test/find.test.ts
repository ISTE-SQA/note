import { findInSource, isSourceRange } from "../src/lib/find";
import { describe, expect, it } from "vitest";

/**
 * Finding inside one document (ADR 0059) — the half of `Ctrl+F` the platform's index cannot answer,
 * because it holds one row per container and can therefore only say *that* a document matched.
 */

const container = { id: "01912f00-0000-7000-8000-0000000000a1", type: "document" };

function hits(source: string, query: string) {
    return [...findInSource(source, query, container)];
}

describe("finding in a document's source", () => {
    it("yields one hit per occurrence, not one per document", () => {
        const found = hits("a cat, a dog, a cat again", "cat");
        expect(found).toHaveLength(2);
        expect(found.map((hit) => hit.locator)).toEqual([
            { from: 2, to: 5 },
            { from: 16, to: 19 }
        ]);
    });

    it("names no position, because there is no name for a character offset", () => {
        // A row's first line is where the hit is, and every hit here is in the document already on
        // screen (ADR 0064). These used to be headed "Match 1", "Match 2" — a heading that says a
        // list is a list, above the one thing on the row worth reading.
        expect(hits("a cat, a dog, a cat again", "cat").map((hit) => hit.title)).toEqual(["", ""]);
    });

    it("keys a hit on where it is, not on which number it is", () => {
        // A list keyed by "the third match" changes identity the moment somebody types a word above
        // it, and the row under the keyboard's cursor moves out from under the reader.
        const [first] = hits("one two", "two");
        expect(first!.id).toBe(`${container.id}#4`);
    });

    it("matches literally and ignores case", () => {
        // A find bar inside one document is the one search here where a person expects the characters
        // they typed rather than the index's `websearch_to_tsquery` grammar.
        expect(hits("Cat CAT cat", "cat")).toHaveLength(3);
        expect(hits("a or b", "or")).toHaveLength(1);
        expect(hits("2 + 2 = 4", "+")).toHaveLength(1);
        expect(hits("what? (really)", "(really)")).toHaveLength(1);
    });

    it("does not overlap one match with the next", () => {
        // "aaaa" holds two "aa"s to a reader, not three.
        expect(hits("aaaa", "aa")).toHaveLength(2);
    });

    it("finds nothing for an empty query", () => {
        expect(hits("anything at all", "")).toEqual([]);
    });

    it("marks the match in the snippet and escapes everything else", () => {
        // Same contract as the server's `ts_headline`: `<mark>` is the only tag that can appear, and
        // the shell rebuilds it as an element rather than trusting the string.
        const [hit] = hits("<script>alert(1)</script> and a cat", "cat");
        expect(hit!.snippet).toContain("<mark>cat</mark>");
        expect(hit!.snippet).toContain("&lt;script&gt;");
        expect(hit!.snippet).not.toContain("<script>");
    });

    it("flattens newlines so a snippet stays one line", () => {
        const [hit] = hits("first line\n\nsecond has a cat", "cat");
        expect(hit!.snippet).not.toContain("\n");
    });

    it("elides the ends it cut, and only those", () => {
        const [near] = hits("cat at the very start", "cat");
        // Nothing was cut from the left, so nothing claims to have been.
        expect(near!.snippet!.startsWith("…")).toBe(false);

        const [far] = hits(`${"x".repeat(200)} cat ${"y".repeat(200)}`, "cat");
        expect(far!.snippet!.startsWith("…")).toBe(true);
        expect(far!.snippet!.endsWith("…")).toBe(true);
    });
});

describe("recognising a locator", () => {
    it("accepts its own and refuses anything else", () => {
        // `reveal` is handed every hit the panel has, including ones another type wrote — a folder's
        // panel lists documents, and clicking one of those must open it rather than be mis-read.
        expect(isSourceRange({ from: 0, to: 3 })).toBe(true);
        expect(isSourceRange(undefined)).toBe(false);
        expect(isSourceRange({ page: 2 })).toBe(false);
        expect(isSourceRange("4")).toBe(false);
    });
});
