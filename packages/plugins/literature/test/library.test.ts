import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";
import { describeRow, matches, sortRows, typeFacets } from "../src/lib/library";

/**
 * The bibliography's own rules: what a row says, what the search box matches, and what order a shelf
 * is read in.
 *
 * All of it is pure — a source carries its whole record in `container.config` — so the interesting
 * cases are the ragged ones every real `.bib` file has: a paper with no author, a book with no year,
 * two entries by the same person in the same year.
 */

let nextId = 0;

function source(fields: Record<string, string>, extra: Partial<Container> = {}): Container {
    const id = `c${++nextId}`;
    return {
        id,
        type: "literature",
        pluginId: "dev.note.literature",
        parentId: "library",
        sortKey: id,
        title: fields.title ?? "",
        icon: null,
        color: null,
        ownerId: "owner",
        config: { entryType: fields.entryType ?? "article", citationKey: fields.key ?? "", fields },
        linkTo: null,
        hasChildren: false,
        permission: "edit",
        createdAt: new Date(1_700_000_000_000).toISOString(),
        updatedAt: new Date(1_700_000_000_000).toISOString(),
        sourceCreatedAt: null,
        sourceUpdatedAt: null,
        deletedAt: null,
        ...extra
    } as Container;
}

const attention = source({
    title: "Attention Is All You Need",
    author: "Vaswani, Ashish and Shazeer, Noam and Parmar, Niki and Uszkoreit, Jakob",
    year: "2017",
    booktitle: "Advances in Neural Information Processing Systems",
    entryType: "inproceedings",
    key: "vaswani2017"
});

const rl = source({
    title: "Reinforcement Learning: An Introduction",
    author: "Sutton, Richard S. and Barto, Andrew G.",
    year: "2018",
    publisher: "MIT Press",
    entryType: "book",
    key: "sutton2018",
    keywords: "reinforcement learning, textbook"
});

describe("describeRow", () => {
    it("reads the venue from whichever field this kind of entry has", () => {
        expect(describeRow(attention).venue).toBe("Advances in Neural Information Processing Systems");
        expect(describeRow(rl).venue).toBe("MIT Press");
    });

    it("prints the authors as a citation does", () => {
        // Three and then `et al.`, which is `formatAuthors` — the point here is that the row uses it,
        // so the list and the citation under it never disagree about who wrote something.
        expect(describeRow(attention).authors).toBe("Vaswani, A., Shazeer, N. & Parmar, N. et al.");
        expect(describeRow(rl).authors).toBe("Sutton, R. S. & Barto, A. G.");
    });
});

describe("matches", () => {
    const row = describeRow(rl);

    it("takes every word, in any field and any order", () => {
        expect(matches(row, "barto 2018")).toBe(true);
        expect(matches(row, "mit press")).toBe(true);
        expect(matches(row, "sutton reinforcement")).toBe(true);
        expect(matches(row, "")).toBe(true);
    });

    it("finds the author as it was written, not only as it is printed", () => {
        // The citation says "Sutton, R. S."; the `.bib` file says "Richard S. Sutton". Somebody
        // searching for the given name is searching for the second one.
        expect(matches(row, "richard")).toBe(true);
    });

    it("refuses a word that is nowhere", () => {
        expect(matches(row, "sutton transformer")).toBe(false);
    });
});

describe("sortRows", () => {
    const rows = [attention, rl].map(describeRow);

    it("shelves alphabetically by author", () => {
        expect(sortRows(rows, "author").map((row) => row.source.citationKey)).toEqual(["sutton2018", "vaswani2017"]);
    });

    it("puts the newest year first, because that is what a year column is asked", () => {
        expect(sortRows(rows, "year").map((row) => row.source.citationKey)).toEqual(["sutton2018", "vaswani2017"]);
    });

    it("orders totally, so two draws of one list agree", () => {
        // Same author, same year: without the tie-break these two could swap between renders, which
        // on a list somebody is clicking down is a row moving under the pointer.
        const first = source({ title: "Alpha", author: "Zhang, Wei", year: "2020" });
        const second = source({ title: "Beta", author: "Zhang, Wei", year: "2020" });
        const both = [second, first].map(describeRow);
        expect(sortRows(both, "author").map((row) => row.title)).toEqual(["Alpha", "Beta"]);
        expect(sortRows(both, "year").map((row) => row.title)).toEqual(["Alpha", "Beta"]);
    });

    it("sorts a source with no author last rather than first", () => {
        const anonymous = describeRow(source({ title: "A pamphlet", year: "1900" }));
        expect(sortRows([anonymous, ...rows], "author").at(-1)!.title).toBe("A pamphlet");
    });
});

describe("typeFacets", () => {
    it("counts the entry types, commonest first", () => {
        const rows = [attention, rl, source({ title: "Another paper", entryType: "inproceedings" })].map(describeRow);
        expect(typeFacets(rows)).toEqual([
            { type: "inproceedings", count: 2 },
            { type: "book", count: 1 }
        ]);
    });

    it("calls an entry with no type what BibTeX does", () => {
        const rows = [source({ title: "Loose note", entryType: "" })].map(describeRow);
        expect(typeFacets(rows)).toEqual([{ type: "misc", count: 1 }]);
    });
});
