// @vitest-environment jsdom
import { linkAt } from "../src/editor/link-bar";
import { markdown } from "@codemirror/lang-markdown";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { noteMarkdownExtensions } from "@note/editor-model";
import { describe, expect, it } from "vitest";

/**
 * Which link, if any, the caret is standing in — the question both the link bar and Ctrl-click ask.
 * Where the bar is drawn and what a click opens are checked in a browser; this is what decides them.
 */

const language = markdown({ extensions: noteMarkdownExtensions });

function at(doc: string, marker = "|"): ReturnType<typeof linkAt> {
    const pos = doc.indexOf(marker);
    const state = EditorState.create({ doc: doc.replace(marker, ""), extensions: [language] });
    ensureSyntaxTree(state, state.doc.length);
    return linkAt(state, pos);
}

describe("linkAt", () => {
    it("finds the target of a markdown link from inside its label", () => {
        expect(at("See [the ex|ample](https://example.com/a) now.")?.href).toBe("https://example.com/a");
    });

    it("finds an autolink and a bare URL", () => {
        expect(at("See <https://example.com/|b> now.")?.href).toBe("https://example.com/b");
        expect(at("See https://example.com/|c now.")?.href).toBe("https://example.com/c");
    });

    it("does not answer at the edges of a link", () => {
        expect(at("See |[x](https://example.com) now.")).toBeNull();
        expect(at("See [x](https://example.com)| now.")).toBeNull();
    });

    it("does not answer for an image, a reference link or an unsafe target", () => {
        expect(at("![pic|ture](https://example.com/p.png)")).toBeNull();
        expect(at("[la|bel][ref]\n\n[ref]: https://example.com")).toBeNull();
        expect(at("[cl|ick](javascript:alert(1))")).toBeNull();
    });

    it("leaves a link to a container here to its badge", () => {
        const href = `${window.location.origin}/c/01a0dad3-d7c7-7e36-a69f-b3bb9cf175ed`;
        expect(at(`[pa|ge](${href})`)).toBeNull();
    });
});
