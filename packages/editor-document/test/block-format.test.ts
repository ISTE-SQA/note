import { EditorSelection, EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { insertCodeBlock, insertDivider, lineBlockOf, toggleLineBlock } from "../src/editor/block-format.js";

function run(
    doc: string,
    anchor: number,
    head: number,
    edit: (state: EditorState) => Parameters<EditorState["update"]>[0]
) {
    const state = EditorState.create({ doc, selection: EditorSelection.single(anchor, head) });
    const next = state.update(edit(state)).state;
    return { doc: next.doc.toString(), head: next.selection.main.head };
}

describe("toggleLineBlock", () => {
    it("makes the caret's line the block, wherever in it the caret is", () => {
        expect(run("buy milk", 4, 4, (s) => toggleLineBlock(s, "bullet")).doc).toBe("- buy milk");
        expect(run("buy milk", 4, 4, (s) => toggleLineBlock(s, "h2")).doc).toBe("## buy milk");
    });

    it("replaces the marker a line already has, and takes it off when it is the same", () => {
        expect(run("- buy milk", 4, 4, (s) => toggleLineBlock(s, "task")).doc).toBe("- [ ] buy milk");
        expect(run("# Title", 3, 3, (s) => toggleLineBlock(s, "h3")).doc).toBe("### Title");
        expect(run("> said", 3, 3, (s) => toggleLineBlock(s, "quote")).doc).toBe("said");
        expect(run("3. third", 4, 4, (s) => toggleLineBlock(s, "ordered")).doc).toBe("third");
    });

    it("numbers the lines of a selection, and keeps a nested item's indentation", () => {
        expect(run("a\nb\nc", 0, 5, (s) => toggleLineBlock(s, "ordered")).doc).toBe("1. a\n2. b\n3. c");
        expect(run("  - nested", 5, 5, (s) => toggleLineBlock(s, "task")).doc).toBe("  - [ ] nested");
        expect(run("  - nested", 5, 5, (s) => toggleLineBlock(s, "h1")).doc).toBe("# nested");
    });

    it("keeps the caret on the same character", () => {
        expect(run("buy milk", 4, 4, (s) => toggleLineBlock(s, "bullet")).head).toBe(6);
    });

    it("puts a caret at the start of the line after the new marker", () => {
        expect(run("", 0, 0, (s) => toggleLineBlock(s, "bullet"))).toEqual({ doc: "- ", head: 2 });
        expect(run("a\n", 2, 2, (s) => toggleLineBlock(s, "task"))).toEqual({ doc: "a\n- [ ] ", head: 8 });
        expect(run("buy milk", 0, 0, (s) => toggleLineBlock(s, "h2")).head).toBe(3);
        expect(run("- buy", 0, 0, (s) => toggleLineBlock(s, "task")).head).toBe(6);
        expect(run("- buy", 1, 1, (s) => toggleLineBlock(s, "bullet"))).toEqual({ doc: "buy", head: 0 });
    });
});

describe("lineBlockOf", () => {
    it("reads the marker", () => {
        expect(lineBlockOf("- [x] done")).toBe("task");
        expect(lineBlockOf("* item")).toBe("bullet");
        expect(lineBlockOf("12) twelfth")).toBe("ordered");
        expect(lineBlockOf("#### deep")).toBeUndefined();
        expect(lineBlockOf("plain")).toBeUndefined();
    });
});

describe("insertCodeBlock and insertDivider", () => {
    it("opens an empty fence with the caret inside, under a line that has text", () => {
        const { doc, head } = run("text", 2, 2, insertCodeBlock);
        expect(doc).toBe("text\n```\n\n```");
        expect(head).toBe("text\n```\n".length);
    });

    it("fences the selected lines", () => {
        expect(run("a\nb", 0, 3, insertCodeBlock).doc).toBe("```\na\nb\n```");
    });

    it("puts a divider on a line of its own", () => {
        expect(run("text", 2, 2, insertDivider).doc).toBe("text\n\n---\n");
        expect(run("", 0, 0, insertDivider).doc).toBe("---\n");
    });
});
