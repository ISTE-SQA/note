import { evidenceFor, findInLibrary, isSourceLocator } from "../src/lib/find.js";
import { describeRow } from "../src/lib/library.js";
import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";

/**
 * `Ctrl+F` on a shelf (ADR 0059).
 *
 * A bibliography is searched by author and year, by citation key and by DOI — none of which is what
 * prose ranking is good at. What is tested here is that all four reach a row, and that the row says
 * **why** it is in the list: a field-aware search that cannot show its evidence looks broken.
 */

function source(fields: Record<string, string>, title: string, key = "key1"): Container {
    return {
        id: `s-${key}`,
        type: "literature",
        title,
        icon: null,
        config: { entryType: "article", citationKey: key, fields },
        parentId: "lib",
        pluginId: "dev.note.literature",
        sortKey: key,
        ownerId: "u",
        linkTo: null,
        hasChildren: false,
        permission: "edit",
        createdAt: "",
        updatedAt: "",
        sourceCreatedAt: null,
        sourceUpdatedAt: null,
        deletedAt: null
    } as unknown as Container;
}

const sutton = source(
    { author: "Sutton, Richard S. and Barto, Andrew G.", year: "2018", publisher: "MIT Press", doi: "10.5555/3312046" },
    "Reinforcement Learning: An Introduction",
    "sutton2018reinforcement"
);
const vaswani = source(
    { author: "Vaswani, Ashish", year: "2017", booktitle: "NeurIPS" },
    "Attention Is All You Need",
    "vaswani2017attention"
);

function hits(query: string) {
    return [...findInLibrary([sutton, vaswani].map(describeRow), query)];
}

describe("finding on a shelf", () => {
    it("narrows by author and year together, which is how a bibliography is searched", () => {
        // Every word has to match, and each of them anywhere: a single-substring match finds nothing
        // for "barto 2018", which is exactly what people type.
        const found = hits("barto 2018");

        expect(found.map((hit) => hit.title)).toEqual(["Reinforcement Learning: An Introduction"]);
    });

    it("finds a source by the key somebody types into a citation", () => {
        const found = hits("vaswani2017attention");

        expect(found).toHaveLength(1);
        // The key is shown because it is what matched, and would be noise on every other row.
        expect(found[0]!.snippet).toContain("<mark>vaswani2017attention</mark>");
    });

    it("finds a source by DOI, punctuation and all", () => {
        const found = hits("10.5555/3312046");

        expect(found).toHaveLength(1);
        expect(found[0]!.snippet).toContain("<mark>10.5555/3312046</mark>");
    });

    it("quotes the citation line, marked, as the evidence", () => {
        const found = hits("barto");

        expect(found[0]!.snippet).toBe("Sutton, R. S. &amp; <mark>Barto</mark>, A. G. · 2018 · MIT Press");
    });

    it("leaves the DOI off a row that did not match on it", () => {
        expect(hits("barto")[0]!.snippet).not.toContain("10.5555");
    });

    it("is a container hit, so a click that cannot be revealed still opens the right thing", () => {
        const found = hits("attention")[0]!;

        expect(found.containerId).toBe("s-vaswani2017attention");
        expect(found.type).toBe("literature");
        expect(found.locator).toEqual({ sourceId: "s-vaswani2017attention" });
    });

    it("reads the shelf in the order the shelf is read", () => {
        // By author, like the list behind the panel. A result list in a different order from the
        // thing it is a view of is two answers to one question.
        expect(hits("2018 2017").map((hit) => hit.title)).toEqual([]);
        expect(hits("e").map((hit) => hit.title)).toEqual([
            "Reinforcement Learning: An Introduction",
            "Attention Is All You Need"
        ]);
    });

    it("has nothing to say about an empty query", () => {
        expect(hits("   ")).toEqual([]);
    });

    it("escapes the citation line and marks only the match", () => {
        // A publisher with an ampersand in it, which is a thing that exists and which the shell
        // renders as markup: `<mark>` is the only tag a snippet may carry.
        const row = describeRow(source({ author: "Ross, Betty", year: "2020", publisher: "Marks & Co" }, "84 Charing"));

        expect(evidenceFor(row, ["marks"])).toBe("Ross, B. · 2020 · <mark>Marks</mark> &amp; Co");
    });

    it("recognises its own locator and nothing else", () => {
        expect(isSourceLocator({ sourceId: "s1" })).toBe(true);
        expect(isSourceLocator({ nodeId: "n1" })).toBe(false);
    });
});
