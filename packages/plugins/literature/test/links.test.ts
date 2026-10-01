import { describe, expect, it } from "vitest";
import { arxivId, bareDoi, linkify, sourceLinks } from "../src/lib/links";
import { authorKey, authorNames, entryLabel, hasAuthor, type SourceFields } from "../src/lib/model";

const record = (fields: Record<string, string>, entryType = "article"): SourceFields => ({
    entryType,
    citationKey: "key",
    fields,
    commentId: null
});

describe("where a source leads", () => {
    it("resolves a DOI however it was written", () => {
        for (const written of [
            "10.1109/CVPR.2016.90",
            "doi:10.1109/CVPR.2016.90",
            "https://doi.org/10.1109/CVPR.2016.90"
        ]) {
            expect(bareDoi(written)).toBe("10.1109/CVPR.2016.90");
        }
        expect(sourceLinks(record({ doi: "doi:10.1109/CVPR.2016.90" }))).toEqual([
            { kind: "doi", label: "DOI", value: "10.1109/CVPR.2016.90", href: "https://doi.org/10.1109/CVPR.2016.90" }
        ]);
    });

    it("gives an arXiv record its abstract and its PDF, and not its url a second time", () => {
        // The shape the arXiv importer writes (`service/sources.ts`), lower-cased by the BibTeX reader.
        const links = sourceLinks(
            record({ eprint: "1512.03385v1", archiveprefix: "arXiv", url: "https://arxiv.org/abs/1512.03385v1" })
        );
        expect(links.map((link) => link.kind)).toEqual(["arxiv", "arxiv-pdf"]);
        expect(links[0]!.href).toBe("https://arxiv.org/abs/1512.03385v1");
        expect(links[1]!.href).toBe("https://arxiv.org/pdf/1512.03385v1");
    });

    it("reads an arXiv id out of a hand-typed link, and does not take another server's eprint for one", () => {
        expect(arxivId({ url: "https://arxiv.org/pdf/2106.09685.pdf" })).toBe("2106.09685");
        expect(arxivId({ eprint: "hep-th/9901001", archiveprefix: "arXiv" })).toBe("hep-th/9901001");
        expect(arxivId({ eprint: "12345", eprinttype: "pubmed" })).toBe("");
    });

    it("links a book by its ISBN and a medical paper by its PubMed id", () => {
        const book = sourceLinks(
            record({ isbn: "978-0-262-03924-6", url: "https://openlibrary.org/isbn/9780262039246" })
        );
        expect(book).toEqual([
            {
                kind: "isbn",
                label: "ISBN",
                value: "978-0-262-03924-6",
                href: "https://openlibrary.org/isbn/9780262039246"
            }
        ]);
        expect(sourceLinks(record({ pmid: "31452104" }))[0]!.href).toBe("https://pubmed.ncbi.nlm.nih.gov/31452104/");
        expect(sourceLinks(record({ isbn: "12" }))).toEqual([]);
    });

    it("keeps a page that is somewhere else, named by its host, and ignores one that is not a web address", () => {
        expect(sourceLinks(record({ doi: "10.1/x", url: "https://www.example.org/paper" }))).toContainEqual({
            kind: "url",
            label: "Link",
            value: "example.org",
            href: "https://www.example.org/paper"
        });
        expect(sourceLinks(record({ url: "\\url{https://example.org/a}" }))[0]!.href).toBe("https://example.org/a");
        expect(sourceLinks(record({ url: "see the library" }))).toEqual([]);
    });
});

describe("links inside a field", () => {
    it("marks the addresses in text, unwraps \\url and leaves trailing punctuation outside", () => {
        expect(linkify("Code at https://github.com/x/y. Data: \\url{https://d.org/z}")).toEqual([
            { text: "Code at " },
            { text: "https://github.com/x/y", href: "https://github.com/x/y" },
            { text: ". Data: " },
            { text: "https://d.org/z", href: "https://d.org/z" }
        ]);
    });

    it("makes a DOI field a link though it is not written as one", () => {
        expect(linkify("doi:10.5555/1", "doi")).toEqual([{ text: "10.5555/1", href: "https://doi.org/10.5555/1" }]);
        expect(linkify("plain text")).toEqual([{ text: "plain text" }]);
    });
});

describe("authors, read in full", () => {
    it("writes every author as they are read aloud, whichever way BibTeX had them", () => {
        expect(authorNames("He, Kaiming and Xiangyu Zhang and Ren, Shaoqing and others")).toEqual([
            "Kaiming He",
            "Xiangyu Zhang",
            "Shaoqing Ren",
            "et al."
        ]);
        expect(authorNames("")).toEqual([]);
    });

    it("knows one person under three spellings, and two people with one surname apart", () => {
        expect(authorKey("He, Kaiming")).toBe(authorKey("Kaiming He"));
        expect(authorKey("K. He")).toBe(authorKey("Kaiming He"));
        expect(authorKey("Gödel, Kurt")).toBe(authorKey("Kurt Godel"));
        expect(hasAuthor("Zhang, Xiangyu and He, Kaiming", "Kaiming He")).toBe(true);
        expect(hasAuthor("He, Xiaofei", "Kaiming He")).toBe(false);
    });

    it("names an entry type for people who do not write BibTeX, and says nothing for misc", () => {
        expect(entryLabel("inproceedings")).toBe("Conference paper");
        expect(entryLabel("misc")).toBe("");
    });
});
