import { parseSearchWords, prefixLexeme } from "../src/index.js";
import { describe, expect, it } from "vitest";

/**
 * Which words have to match exactly, and which are still being typed.
 *
 * Shared with the desktop's index (ADR 0061), so the cases below are the contract both databases
 * answer: a disagreement here is two searches that return different things for the same box, with
 * nothing to see in either.
 */
describe("splitting a search box's words", () => {
    it("prefixes the word the caret is in, and hands the rest to websearch", () => {
        expect(parseSearchWords("mail arch")).toMatchObject({ head: "mail", prefix: "arch", combine: "and" });
    });

    it("prefixes a lone word, with nothing for websearch to do", () => {
        expect(parseSearchWords("docum")).toMatchObject({ head: "", prefix: "docum" });
    });

    it("leaves a finished word alone", () => {
        // The space is the whole signal, and it is the one the reader gave.
        expect(parseSearchWords("test ")).toMatchObject({ head: "test", prefix: "" });
    });

    it("keeps a closed phrase whole when it is the last thing typed", () => {
        // Balanced quotes, so the caret is outside — but the last token is `fox"`, and prefixing it
        // would leave `report "brown` behind: an opening quote with nothing to close it.
        expect(parseSearchWords('report "brown fox"')).toMatchObject({
            head: 'report "brown fox"',
            prefix: ""
        });
    });

    it("keeps a quoted phrase whole while the caret is inside it", () => {
        expect(parseSearchWords('"annual rep')).toMatchObject({ prefix: "" });
        // Closed again, and the word after it is being typed once more.
        expect(parseSearchWords('"annual report" dra')).toMatchObject({
            head: '"annual report"',
            prefix: "dra"
        });
    });

    it("does not prefix a half-typed exclusion", () => {
        // `-dra:*` would hide every draft, drawing and dragon while the reader was still typing.
        expect(parseSearchWords("invoice -dra")).toMatchObject({ head: "invoice -dra", prefix: "" });
    });

    it("reads a trailing or as the join rather than as a word", () => {
        expect(parseSearchWords("mail or arch")).toMatchObject({ head: "mail", prefix: "arch", combine: "or" });
        // And an `or` that is itself the last thing typed is an operator, not a prefix.
        expect(parseSearchWords("mail or")).toMatchObject({ prefix: "" });
    });

    it("survives punctuation the reader is in the middle of typing", () => {
        expect(prefixLexeme("foo(")).toBe("foo");
        expect(prefixLexeme("a:b")).toBe("ab");
        expect(prefixLexeme("!!!")).toBe("");
        // Nothing left to prefix is not a prefix, rather than an empty one that would fail to_tsquery.
        expect(parseSearchWords("report !!!")).toMatchObject({ prefix: "" });
    });

    it("keeps what a simple configuration would keep", () => {
        // No stemming, mixed German and English: a lexeme is whatever was typed.
        expect(prefixLexeme("Größenordnung")).toBe("Größenordnung");
        expect(parseSearchWords("Bestell")).toMatchObject({ prefix: "Bestell" });
    });
});

describe("the relaxed second attempt", () => {
    it("offers every word as a prefix", () => {
        expect(parseSearchWords("mail arch").relaxed).toEqual(["mail", "arch"]);
    });

    it("offers nothing where the reader used the syntax", () => {
        // Flattening a phrase or dropping an exclusion answers a different question — and doing it
        // only when the first answer was empty is exactly when nobody would notice.
        expect(parseSearchWords('"annual report"').relaxed).toEqual([]);
        expect(parseSearchWords("invoice -draft").relaxed).toEqual([]);
        expect(parseSearchWords("mail or arch").relaxed).toEqual([]);
    });

    it("offers nothing for an empty box", () => {
        expect(parseSearchWords("").relaxed).toEqual([]);
        expect(parseSearchWords("   ").relaxed).toEqual([]);
    });
});
