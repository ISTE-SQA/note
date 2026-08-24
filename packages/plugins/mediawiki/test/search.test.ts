import { markedSnippet } from "../service/mediawiki.js";
import { describe, expect, it } from "vitest";

/**
 * The wiki's own highlighted extract, turned into a snippet this product may render (ADR 0062).
 *
 * The whole of what is tested here is a boundary: `list=search` answers with **somebody else's HTML**,
 * the shell renders a snippet as markup in order to show the highlight, and `<mark>` is the only tag
 * that may survive the trip. Everything else about the translation is cosmetic; this part is not.
 */
describe("a wiki's search snippet", () => {
    it("keeps the wiki's own highlight, as the one tag a snippet may carry", () => {
        expect(markedSnippet('the <span class="searchmatch">rollback</span> took eleven minutes')).toBe(
            "the <mark>rollback</mark> took eleven minutes"
        );
    });

    it("drops every other tag the wiki put in", () => {
        // MediaWiki emits more than the highlight — bold from the article, a stray unclosed anything.
        expect(markedSnippet('a <b>bold</b> <span class="searchmatch">claim</span><div>')).toBe(
            "a bold <mark>claim</mark>"
        );
    });

    it("turns a page that contains markup into the words it contains", () => {
        // The page is *about* a script tag. Rendered as markup this would be a script tag, in the
        // shell's own DOM, from a wiki nobody in this instance controls.
        expect(markedSnippet("use &lt;script&gt; to break it")).toBe("use &lt;script&gt; to break it");
        expect(markedSnippet("use <script>alert(1)</script> to break it")).toBe("use alert(1) to break it");
    });

    it("shows an ampersand as an ampersand", () => {
        // Escaped once by the API and once by us reads as `A&amp;B` in the result list, which is the
        // sort of wrongness that looks like a rendering fault rather than a security decision.
        expect(markedSnippet("A&amp;B merged")).toBe("A&amp;B merged");
    });

    it("has nothing to say about a page with no extract", () => {
        expect(markedSnippet("")).toBe("");
    });
});
