import { formatBibtex, parseBibtex, suggestKey } from "../src/lib/bibtex.js";
import {
    formatAuthors,
    formatCitation,
    fromBibtex,
    parseSources,
    readSource,
    sourceConfig,
    sourceToText,
    sourceUrl,
    toBibtex
} from "../src/lib/model.js";
import { describe, expect, it } from "vitest";

/**
 * The BibTeX conversion, which is the whole of what §7.10 asks for that can be got wrong silently:
 * a dropped field, a mangled umlaut, an author list read backwards.
 */

const entry = `
@article{sutton2018,
  author  = {Sutton, Richard S. and Barto, Andrew G.},
  title   = {Reinforcement Learning: An Introduction},
  journal = {MIT Press},
  year    = 2018,
  doi     = {10.5555/3312046},
  note    = {Second edition}
}
`;

describe("parseBibtex", () => {
    it("reads a braced entry with every value shape in it", () => {
        const [parsed] = parseBibtex(entry);
        expect(parsed.type).toBe("article");
        expect(parsed.key).toBe("sutton2018");
        expect(parsed.fields.author).toBe("Sutton, Richard S. and Barto, Andrew G.");
        expect(parsed.fields.year).toBe("2018");
        expect(parsed.fields.doi).toBe("10.5555/3312046");
    });

    it("reads quoted values and nested braces", () => {
        const [parsed] = parseBibtex('@book{k, title = "The {TeX}book", publisher = {Addison{-}Wesley}}');
        expect(parsed.fields.title).toBe("The TeXbook");
        expect(parsed.fields.publisher).toBe("Addison-Wesley");
    });

    it("resolves the accents a publisher's export contains", () => {
        const [parsed] = parseBibtex('@article{k, author = {Sch{\\"o}nherr, J{\\"u}rgen}, title = {Gr{\\"o}{\\ss}e}}');
        expect(parsed.fields.author).toBe("Schönherr, Jürgen");
        expect(parsed.fields.title).toBe("Größe");
    });

    it("decodes the HTML entities Crossref deposits in its records", () => {
        const [parsed] = parseBibtex(
            "@inproceedings{k, booktitle = {Knowledge Discovery &amp; Data Mining}, title = {A &lt;b&gt; tag}}"
        );
        expect(parsed.fields.booktitle).toBe("Knowledge Discovery & Data Mining");
        expect(parsed.fields.title).toBe("A <b> tag");
    });

    it("reads several entries and skips @string and @comment", () => {
        const file = `@string{mit = "MIT Press"}\n${entry}\n@comment{ignore me}\n@book{knuth1984, title = {The TeXbook}}`;
        expect(parseBibtex(file).map((one) => one.key)).toEqual(["sutton2018", "knuth1984"]);
    });

    it("reads every entry of a real .bib file, around the blocks that are not sources", () => {
        const file = [
            "% Exported by JabRef — a line comment with an address in it: someone@example.org",
            '@preamble{"\\providecommand{\\noopsort}[1]{}"}',
            '@string(mitpress = "MIT Press (Cambridge)")',
            "@comment{a parenthesis in prose (see below, which never closes}",
            "",
            "@article{first, title = {A {Nested {Brace}} Title}, author = {One, A.}, doi = {10.1/one}}",
            "@Book{second,title={Back to back},year=1999}@inproceedings{third,",
            "  title = {No blank line before me}",
            "}",
            "",
            "",
            "@misc(fourth, title = {Parenthesised, with a ) inside braces})",
            "@article{first, title = {The same key again}}",
            "@comment{jabref-meta: databaseType:bibtex;}"
        ].join("\n");
        const parsed = parseBibtex(file);
        expect(parsed.map((one) => one.key)).toEqual(["first", "second", "third", "fourth", "first"]);
        expect(parsed[0].fields.title).toBe("A Nested Brace Title");
        expect(parsed[1].type).toBe("book");
        expect(parsed[3].fields.title).toBe("Parenthesised, with a ) inside braces");
    });

    it("finds nothing in text that is not BibTeX", () => {
        expect(parseBibtex("Dear all, please cite the paper.")).toEqual([]);
        expect(parseBibtex("")).toEqual([]);
    });

    it("keeps the fields of an entry that is truncated", () => {
        const [parsed] = parseBibtex("@article{half, author = {Someone}, title = {A title");
        expect(parsed.fields.author).toBe("Someone");
    });
});

describe("formatBibtex", () => {
    it("round-trips an entry", () => {
        const [parsed] = parseBibtex(entry);
        const [again] = parseBibtex(formatBibtex(parsed));
        expect(again).toEqual(parsed);
    });

    it("writes the conventional field order and drops empty fields", () => {
        const text = formatBibtex({
            type: "article",
            key: "k",
            fields: { year: "2018", author: "A", title: "T", note: "" }
        });
        expect(text.indexOf("author")).toBeLessThan(text.indexOf("title"));
        expect(text.indexOf("title")).toBeLessThan(text.indexOf("year"));
        expect(text).not.toContain("note");
    });

    it("suggests a key from the first author and the year", () => {
        expect(suggestKey({ author: "Sutton, Richard S. and Barto, Andrew G.", year: "2018" }, "x")).toBe("sutton2018");
        expect(suggestKey({ author: "Andrew G. Barto", year: "1998" }, "x")).toBe("barto1998");
        expect(suggestKey({}, "Some Title")).toBe("sometitle");
    });
});

describe("the source model", () => {
    it("keeps unknown fields through a round trip", () => {
        const { source, title } = fromBibtex(
            parseBibtex("@misc{k, title={T}, eprint={2401.00001}, archiveprefix={arXiv}}")[0]
        );
        const stored = readSource(sourceConfig(source), title);
        expect(stored.fields.eprint).toBe("2401.00001");
        expect(toBibtex(stored, title)).toContain("archiveprefix = {arXiv}");
    });

    it("makes one source per entry in a file", () => {
        expect(parseSources(`${entry}\n@book{knuth1984, title = {The TeXbook}}`).map((one) => one.title)).toEqual([
            "Reinforcement Learning: An Introduction",
            "The TeXbook"
        ]);
    });

    it("takes the container's title as the title, whatever the config says", () => {
        const stored = readSource({ fields: { title: "Old" } }, "Renamed in the tree");
        expect(stored.fields.title).toBe("Renamed in the tree");
    });

    /**
     * The shape the **assistant** writes, which is flat: `agentSchema` declares `author` and `year`
     * as properties of their own, and `operations/fields.ts` puts every property that is not `title`,
     * `content` or `append` straight into `container.config`. Read only from `config.fields`, all of
     * it was discarded in silence — measured on 2026-08-24, a record created with author, year, DOI
     * and abstract all supplied projected as its title and a full stop.
     */
    it("reads a field written flat, which is how the assistant writes one", () => {
        const stored = readSource(
            { entryType: "inproceedings", author: "He, Kaiming", year: "2016", doi: "10.1109/CVPR.2016.90" },
            "Deep Residual Learning"
        );
        expect(stored.entryType).toBe("inproceedings");
        expect(stored.fields.author).toBe("He, Kaiming");
        expect(stored.fields.year).toBe("2016");
        expect(sourceToText(stored, "Deep Residual Learning")).toContain("He, K. (2016)");
    });

    it("lets the nested shape win, because that is the one this plugin writes", () => {
        const stored = readSource({ author: "Somebody Else", fields: { author: "Knuth, D. E." } }, "The TeXbook");
        expect(stored.fields.author).toBe("Knuth, D. E.");
    });
});

describe("citations", () => {
    it("shortens both shapes of author name", () => {
        expect(formatAuthors("Sutton, Richard S.")).toBe("Sutton, R. S.");
        expect(formatAuthors("Richard S. Sutton")).toBe("Sutton, R. S.");
    });

    it("joins two and three authors, and says et al. beyond that", () => {
        expect(formatAuthors("A One and B Two")).toBe("One, A. & Two, B.");
        expect(formatAuthors("A One and B Two and C Three and D Four")).toContain("et al.");
    });

    it("writes the citation an embed shows", () => {
        const { source, title } = fromBibtex(parseBibtex(entry)[0]);
        expect(formatCitation(source, title)).toBe(
            "Sutton, R. S. & Barto, A. G. (2018) Reinforcement Learning: An Introduction. MIT Press."
        );
    });

    it("resolves a DOI to a URL and leaves a real URL alone", () => {
        expect(sourceUrl(readSource({ fields: { doi: "10.5555/3312046" } }))).toBe("https://doi.org/10.5555/3312046");
        expect(sourceUrl(readSource({ fields: { url: "https://example.org/p" } }))).toBe("https://example.org/p");
        expect(sourceUrl(readSource({ fields: {} }))).toBe("");
    });

    it("projects to text for the agent and the index", () => {
        const { source, title } = fromBibtex(
            parseBibtex(`@article{k, title={T}, author={A One}, abstract={Why it matters}, keywords={a, b}}`)[0]
        );
        const text = sourceToText(source, title);
        expect(text).toContain("One, A.");
        expect(text).toContain("Why it matters");
        expect(text).toContain("Keywords: a, b");
    });
});
