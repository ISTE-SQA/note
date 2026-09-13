import { fuzzyCandidate, nameContainsPattern, parseSearchWords, prefixLexeme } from "../src/index.js";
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
        expect(parseSearchWords("mail arch")).toEqual({ head: "mail", prefix: "arch", combine: "and" });
    });

    it("prefixes a lone word, with nothing for websearch to do", () => {
        expect(parseSearchWords("docum")).toMatchObject({ head: "", prefix: "docum" });
    });

    it("prefixes the last word whether or not the box has trailing space in it", () => {
        // Every caller trims before this is reached — the shell, the platform and the desktop index
        // all do — so a trailing space is not a signal that can be read here, and is not read as one.
        expect(parseSearchWords("test ")).toEqual(parseSearchWords("test"));
        expect(parseSearchWords("  mail arch  ")).toMatchObject({ head: "mail", prefix: "arch" });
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

describe("what may be offered to a spelling correction", () => {
    it("takes an ordinary query", () => {
        expect(fuzzyCandidate("documnet")).toBe("documnet");
        expect(fuzzyCandidate("  team meetnig  ")).toBe("team meetnig");
    });

    it("refuses a query too short to tell a typo from a prefix", () => {
        // Three characters is one trigram, so `hte` is 0.50 similar to ten unrelated titles.
        expect(fuzzyCandidate("hte")).toBe("");
        expect(fuzzyCandidate("")).toBe("");
    });

    it("refuses a query whose syntax it would have to ignore", () => {
        // Trigrams do not read `-` or quotes: they would be compared as characters, so an exclusion
        // would quietly become part of the thing being matched.
        expect(fuzzyCandidate('"annual report"')).toBe("");
        expect(fuzzyCandidate("invoice -draft")).toBe("");
        expect(fuzzyCandidate("mail or arch")).toBe("");
    });
});

describe("what may be matched as a run of characters in a name", () => {
    it("takes a file name, hyphens and dots included", () => {
        expect(nameContainsPattern("notes")).toBe("%notes%");
        expect(nameContainsPattern("meeting-notes.md")).toBe("%meeting-notes.md%");
    });

    it("escapes what ilike would read as a wildcard", () => {
        expect(nameContainsPattern("100%_done\\")).toBe("%100\\%\\_done\\\\%");
    });

    it("refuses a query too short for the trigram index, and syntax it would have to ignore", () => {
        expect(nameContainsPattern("ab")).toBe("");
        expect(nameContainsPattern('"annual report"')).toBe("");
        expect(nameContainsPattern("invoice -draft")).toBe("");
        expect(nameContainsPattern("mail or arch")).toBe("");
    });
});
