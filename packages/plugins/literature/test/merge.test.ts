import { describe, expect, it } from "vitest";
import { mergeSource, readSource, type SourceFields } from "../src/lib/model";

/**
 * What a lookup does to a record that already has something in it (ADR 0073).
 *
 * It used to be a replace, and the cost was invisible until it bit: a source somebody had typed a
 * page number, a note and a corrected author into came back as whatever Crossref holds, with no undo.
 * The rule now is one line — what is here wins, what is missing is filled in — and these are the four
 * ways that rule is asked.
 */

function source(fields: Record<string, string>, extra: Partial<SourceFields> = {}): SourceFields {
    return { entryType: "", citationKey: "", fields, commentId: null, ...extra };
}

describe("merging a looked-up record", () => {
    it("fills what is missing", () => {
        const merged = mergeSource(
            source({ author: "Vaswani" }),
            "Attention Is All You Need",
            source({ author: "Vaswani, A.", year: "2017", journal: "NeurIPS" }),
            "Attention Is All You Need"
        );

        expect(merged.source.fields.year).toBe("2017");
        expect(merged.source.fields.journal).toBe("NeurIPS");
        expect(merged.filled.sort()).toEqual(["journal", "year"]);
    });

    it("keeps what is there, and says where the two disagree", () => {
        const merged = mergeSource(
            source({ author: "Vaswani", pages: "5998--6008", note: "read for the seminar" }),
            "Attention Is All You Need",
            source({ author: "Vaswani, A.", pages: "1--11" }),
            "Attention Is All You Need"
        );

        expect(merged.source.fields.author).toBe("Vaswani");
        expect(merged.source.fields.pages).toBe("5998--6008");
        // The reader's own note is not a bibliographic field a lookup has an opinion about, and it is
        // still here — which is the whole complaint this fixes.
        expect(merged.source.fields.note).toBe("read for the seminar");
        expect(merged.kept.map((entry) => entry.field).sort()).toEqual(["author", "pages"]);
        expect(merged.kept.find((entry) => entry.field === "pages")?.theirs).toBe("1--11");
    });

    it("takes the looked-up title only for a record nobody has named", () => {
        const blank = mergeSource(source({}), "Untitled source", source({}), "Attention Is All You Need");
        expect(blank.title).toBe("Attention Is All You Need");
        expect(blank.filled).toContain("title");

        const named = mergeSource(source({}), "The transformer paper", source({}), "Attention Is All You Need");
        expect(named.title).toBe("The transformer paper");
        expect(named.kept.map((entry) => entry.field)).toEqual(["title"]);
    });

    it("never takes the citation key or the comment", () => {
        // A citation key is a name somebody uses in a paper they are writing, and the comment is a
        // page of their own about this source. Neither is the lookup's to replace.
        const merged = mergeSource(
            source({}, { citationKey: "vaswani17", entryType: "inproceedings", commentId: "doc-1" }),
            "Attention",
            source({}, { citationKey: "Vaswani2017Attention", entryType: "article" }),
            "Attention"
        );

        expect(merged.source.citationKey).toBe("vaswani17");
        expect(merged.source.entryType).toBe("inproceedings");
        expect(merged.source.commentId).toBe("doc-1");
    });

    it("treats a field cleared in the form as missing", () => {
        // `setField` deletes an emptied box, but a record written by something else may hold "".
        const merged = mergeSource(source({ year: "  " }), "A paper", source({ year: "2017" }), "A paper");
        expect(merged.source.fields.year).toBe("2017");
        expect(merged.kept).toEqual([]);
    });

    it("merges over a record read straight out of a container", () => {
        const current = readSource({ fields: { author: "Meier" }, citationKey: "meier26" }, "A paper");
        const merged = mergeSource(current, "A paper", source({ author: "Meier, A.", doi: "10.1/x" }), "A paper");
        expect(merged.source.fields.doi).toBe("10.1/x");
        expect(merged.source.fields.author).toBe("Meier");
        expect(merged.source.citationKey).toBe("meier26");
    });
});
