import { parseSnippet } from "@/components/search/snippet";
import { describe, expect, it } from "vitest";

/**
 * The one place user-authored container text reaches the shell's DOM. The claim under test is not
 * that the server escapes correctly — it does, and the server suite says so — but that it would not
 * matter if it stopped: whatever arrives, nothing but `<mark>` survives as markup.
 */

describe("parseSnippet", () => {
    it("splits the server's marks out as segments and decodes the escaped rest", () => {
        expect(parseSnippet("a &amp; <mark>match</mark> here")).toEqual([
            { text: "a & ", marked: false },
            { text: "match", marked: true },
            { text: " here", marked: false }
        ]);
    });

    it("marks a snippet that opens on a match", () => {
        expect(parseSnippet("<mark>Note</mark>book")).toEqual([
            { text: "Note", marked: true },
            { text: "book", marked: false }
        ]);
    });

    it("keeps markup the server failed to escape as text", () => {
        // The caller renders segments into text nodes, so a tag that got through is displayed rather
        // than parsed — which is the whole point of not using `v-html`.
        const segments = parseSnippet('<img src=x onerror="alert(1)"> and <script>alert(2)</script>');
        expect(segments).toHaveLength(1);
        expect(segments[0]!.marked).toBe(false);
        expect(segments[0]!.text).toBe('<img src=x onerror="alert(1)"> and <script>alert(2)</script>');
    });

    it("decodes escaped markup without ever reconstructing it", () => {
        expect(parseSnippet("&lt;script&gt;alert(1)&lt;/script&gt;")).toEqual([
            { text: "<script>alert(1)</script>", marked: false }
        ]);
    });

    it("decodes numeric references and leaves unknown ones alone", () => {
        expect(parseSnippet("&#39;quoted&#x27; &unknown; &#0;")).toEqual([
            { text: "'quoted' &unknown; &#0;", marked: false }
        ]);
    });

    it("survives an unbalanced run without turning a tag into an element", () => {
        expect(parseSnippet("<mark>a<mark>b</mark>")).toEqual([
            { text: "a", marked: true },
            { text: "b", marked: false }
        ]);
    });

    it("has nothing to render for an empty snippet", () => {
        expect(parseSnippet("")).toEqual([]);
    });
});
