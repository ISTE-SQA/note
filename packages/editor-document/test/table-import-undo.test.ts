// @vitest-environment jsdom
import { pasteSource } from "../src/editor/clipboard";
import { CONTENT, documentText } from "../src/editor/collab";
import { loroCollab } from "../src/editor/crdt";
import { tableImport } from "../src/editor/table-import";
import { markdown } from "@codemirror/lang-markdown";
import { EditorView } from "@codemirror/view";
import { encodeEmbed, noteMarkdownExtensions } from "@note/editor-model";
import type { ContainerContext } from "@note/plugin-api";
import { LoroDoc } from "loro-crdt";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * A pasted table becoming a table container, as far as Ctrl-Z is concerned (`table-import.ts`).
 *
 * Reported against a page of thirteen tables: the paste was fourteen undo steps, each Ctrl-Z took one
 * table back to pipes, the importer made a new container for those pipes, and every undo and redo
 * after that made one more. The fake capability below counts what a server would have been asked for.
 */

const table = (name: string): string => `| ${name} | b |\n| --- | --- |\n| 1 | 2 |`;

let view: EditorView | undefined;

function setup(text: string) {
    const doc = new LoroDoc();
    doc.getText(CONTENT).insert(0, text);
    doc.commit();
    let made = 0;
    const invoke = vi.fn(async () => ({ containerId: `table-${(made += 1)}` }));
    const ctx = {
        containerId: "page",
        permission: { value: "edit" },
        capabilities: { get: async () => ({ name: "table.fromCells", providerId: "table", invoke }) },
        log: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }
    } as unknown as ContainerContext;

    const page = document.createElement("div");
    page.setAttribute("data-note-page", "");
    document.body.append(page);
    view = new EditorView({
        doc: text,
        selection: { anchor: text.length },
        parent: page,
        extensions: [
            markdown({ extensions: noteMarkdownExtensions }),
            loroCollab(doc, documentText, { mergeInterval: 0 }),
            tableImport(ctx)
        ]
    });
    view.focus();
    return { view, doc, invoke };
}

const embed = (id: string): string => encodeEmbed({ containerId: id, mode: "embed" });

function press(view: EditorView, key: string): void {
    view.contentDOM.dispatchEvent(
        new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true, cancelable: true })
    );
}

// jsdom lays nothing out, and a measure after a focused edit reads rectangles off a text range.
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

afterEach(() => {
    view?.destroy();
    view = undefined;
    document.body.replaceChildren();
});

describe("a pasted table, undone and redone", () => {
    it("makes every table at once and takes back the paste in one step", async () => {
        const { view, doc, invoke } = setup("intro\n");
        view.dispatch(pasteSource(view.state, `${table("a")}\n\nmiddle\n\n${table("c")}\n`));
        await vi.waitFor(() => expect(view.state.doc.toString()).not.toContain("| ---"));

        expect(invoke).toHaveBeenCalledTimes(2);
        const converted = `intro\n${embed("table-1")}\n\nmiddle\n\n${embed("table-2")}\n`;
        expect(view.state.doc.toString()).toBe(converted);
        expect(doc.getText(CONTENT).toString()).toBe(converted);

        press(view, "z");
        expect(view.state.doc.toString()).toBe("intro\n");
        press(view, "y");
        expect(view.state.doc.toString()).toBe(converted);
        press(view, "z");
        press(view, "y");

        // Nothing came back as pipes, so nothing was made again.
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(invoke).toHaveBeenCalledTimes(2);
        expect(view.state.doc.toString()).toBe(converted);
    });

    it("leaves pipes an undo brought back as pipes until they are edited", async () => {
        const { view, invoke } = setup("intro\n");
        // Typed rather than pasted: the conversion joins the keystroke that finished the table, and an
        // undo of that keystroke is what brings the rest of the pipes back.
        view.dispatch({ changes: { from: 6, insert: `${table("a")}\n` } });
        view.dispatch({ changes: { from: 6 + table("a").length + 1, insert: "x" }, userEvent: "input.type" });
        await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
        await vi.waitFor(() => expect(view.state.doc.toString()).toBe(`intro\n${embed("table-1")}\nx`));

        press(view, "z");
        expect(view.state.doc.toString()).toBe(`intro\n${table("a")}\n`);
        view.dispatch({ changes: { from: 0, insert: "more " }, userEvent: "input.type" });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(invoke).toHaveBeenCalledTimes(1);

        // Edited, it is a table somebody is writing again, and it becomes one.
        const cell = view.state.doc.toString().indexOf("| 1 |") + 2;
        view.dispatch({ changes: { from: cell, to: cell + 1, insert: "9" }, userEvent: "input.type" });
        await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
    });
});
