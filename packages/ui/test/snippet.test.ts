import { escapeSnippet, markWords, queryWords, snippetAround } from "../src/lib/snippet.js";
import { describe, expect, it } from "vitest";

/**
 * The one field the UI renders as markup rather than as text (ADR 0059).
 *
 * Which makes this the file where an escaping mistake becomes a script tag from somebody's document
 * running in the shell. Every case below is about that boundary or about the arithmetic that makes it
 * hard: offsets taken before an escape do not survive it, because `&` becomes five characters.
 */

describe("a hit's snippet", () => {
    it("escapes the three characters that could start a tag", () => {
        // Quotes are left alone: a snippet is text content, never an attribute value.
        expect(escapeSnippet('<script>alert("&")</script>')).toBe('&lt;script&gt;alert("&amp;")&lt;/script&gt;');
    });

    it("quotes around a match and elides what it cut", () => {
        const source = `${"x".repeat(60)}needle${"y".repeat(60)}`;

        const snippet = snippetAround(source, 60, 66);

        expect(snippet.startsWith("…")).toBe(true);
        expect(snippet.endsWith("…")).toBe(true);
        expect(snippet).toContain("<mark>needle</mark>");
    });

    it("collapses whitespace, so one match cannot push a row out of view", () => {
        expect(snippetAround("a\n\n  b needle c", 7, 13)).toBe("a b <mark>needle</mark> c");
    });
});

describe("marking several words in one line", () => {
    it("marks every occurrence of every word", () => {
        expect(markWords("Barto 2018 Barto", ["barto", "2018"])).toBe(
            "<mark>Barto</mark> <mark>2018</mark> <mark>Barto</mark>"
        );
    });

    it("escapes what it does not mark, and what it does", () => {
        // The ampersand is five characters after escaping, so anything that took offsets first and
        // escaped afterwards lands inside the entity and produces `&am<mark>p;`.
        expect(markWords("Marks & Co", ["co"])).toBe("Marks &amp; <mark>Co</mark>");
        expect(markWords("<b>bold</b>", ["<b>"])).toBe("<mark>&lt;b&gt;</mark>bold&lt;/b&gt;");
    });

    it("does not put a mark inside a mark when one word contains another", () => {
        expect(markWords("carts", ["car", "cart"])).toBe("<mark>cart</mark>s");
    });

    it("escapes everything when there is nothing to mark", () => {
        expect(markWords("a & b", [])).toBe("a &amp; b");
        expect(markWords("a & b", ["  "])).toBe("a &amp; b");
    });
});

describe("queryWords", () => {
    it("keeps what was typed and drops what only steers the search", () => {
        expect(queryWords('test "meeting notes" -draft or arch*')).toEqual(["test", "meeting", "notes", "arch"]);
    });

    it("marks a name with the words, including the one still being typed", () => {
        expect(markWords("Tests / Meeting notes", queryWords("meeting no"))).toBe(
            "Tests / <mark>Meeting</mark> <mark>no</mark>tes"
        );
    });
});
