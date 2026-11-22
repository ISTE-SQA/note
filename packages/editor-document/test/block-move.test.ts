// @vitest-environment jsdom
import { sharesAPage } from "../src/editor/block-move";
import { describe, expect, it } from "vitest";

/**
 * Which two editors count as being **on the same page**, which is the whole of what decides whether a
 * dragged block moves or is embedded a second time (ADR 0012).
 *
 * Every container the shell mounts is a shadow root, so this is a question about shadow roots and can
 * be asked of a handful of divs. The case that was wrong is the last one but two: **two cells of one
 * table**, which are siblings in a single root and contain each other in neither direction — the test
 * before this asked "is one of these inside the other", and answered no for a card dragged from one
 * cell of a table to the next. Reported on 2026-08-28 as the move still copying.
 */

/** A container mounted inside `parent`: a host element with an open root, as `ContainerHost` makes. */
function mount(parent: ParentNode): ShadowRoot {
    const host = document.createElement("div");
    parent.appendChild(host);
    return host.attachShadow({ mode: "open" });
}

function editorIn(root: ParentNode): HTMLElement {
    const editor = document.createElement("div");
    editor.className = "cm-content";
    root.appendChild(editor);
    return editor;
}

describe("the surface two editors share", () => {
    it("is the same for two cells of one table", () => {
        const page = mount(document.body);
        const table = mount(page);
        expect(sharesAPage(editorIn(table), editorIn(table))).toBe(true);
    });

    it("is the same for a page and a cell of a table on it", () => {
        const page = mount(document.body);
        const table = mount(page);
        expect(sharesAPage(editorIn(page), editorIn(table))).toBe(true);
    });

    it("is the same for a cell and a page embedded in another cell", () => {
        const page = mount(document.body);
        const table = mount(page);
        const inner = mount(table);
        expect(sharesAPage(editorIn(table), editorIn(inner))).toBe(true);
    });

    it("differs between two documents in two panes", () => {
        const one = mount(document.body);
        const other = mount(document.body);
        expect(sharesAPage(editorIn(one), editorIn(other))).toBe(false);
    });

    it("differs between a cell and a document open in another pane", () => {
        const page = mount(document.body);
        const table = mount(page);
        const other = mount(document.body);
        expect(sharesAPage(editorIn(table), editorIn(other))).toBe(false);
    });

    it("falls back to containment for an editor the shell mounts with no container around it", () => {
        // Two composers in the shell's own DOM share no root at all, and the document is not a page.
        const composer = editorIn(document.body);
        const another = editorIn(document.body);
        expect(sharesAPage(composer, another)).toBe(false);
        expect(sharesAPage(composer, composer)).toBe(true);
    });
});
