// @vitest-environment jsdom
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { blockDropLine, blockDropTarget, showBlockDropLine } from "../src/editor/block-drop";

/**
 * **One insertion rule exists at a time, and only while somebody is claiming it.**
 *
 * A page holds many editors — every cell of a table is a document (ADR 0072) — and one drag crosses
 * them freely. Each was left to take its own rule down, and the two notices that would tell it to are
 * both missing where it matters: `dragleave` never arrives when the pointer leaves over a card (a
 * widget that ignores events, so CodeMirror drops them), and `dragend` fires only on the element the
 * drag started from. Reported on 2026-08-28 as three rules on screen at once, two of them still there
 * after the drop.
 *
 * The arbitration is therefore in `block-drop.ts` rather than in each editor, and it is asked here of
 * two plain views: nothing below needs a table, a card, or a browser that can drag.
 */
const views: EditorView[] = [];

function editor(doc: string): EditorView {
    const view = new EditorView({ state: EditorState.create({ doc, extensions: [blockDropLine()] }) });
    views.push(view);
    return view;
}

/**
 * A `dragover` as the browser sends it: **one** event, which goes down to the target and back up
 * again, with the editor's own handler claiming somewhere in the middle. One event and not two,
 * because "was this rule claimed for the pointer where it is now" is asked by identity.
 */
function dragover(claim?: () => void): void {
    const claiming = (): void => claim?.();
    document.body.addEventListener("dragover", claiming);
    document.body.dispatchEvent(new Event("dragover", { bubbles: true, cancelable: true }));
    document.body.removeEventListener("dragover", claiming);
}

afterEach(() => {
    for (const view of views.splice(0)) {
        view.destroy();
    }
});

describe("the one rule on screen", () => {
    it("goes out in the editor that had it when another draws one", () => {
        const page = editor("one\ntwo");
        const cell = editor("");
        showBlockDropLine(page, 2);
        showBlockDropLine(cell, 1);
        expect(blockDropTarget(page.state)).toBe(null);
        expect(blockDropTarget(cell.state)).toBe(1);
    });

    it("stays while its own editor keeps claiming it", () => {
        const page = editor("one\ntwo");
        showBlockDropLine(page, 2);
        showBlockDropLine(page, 2);
        expect(blockDropTarget(page.state)).toBe(2);
    });

    it("goes out on a `dragover` nobody claims", () => {
        const page = editor("one\ntwo");
        // The first one is claimed — the pointer is over the text — and the second is not, which is
        // what the pointer moving onto the sidebar, a plugin's own drop target or the shell's chrome
        // looks like from here.
        dragover(() => showBlockDropLine(page, 2));
        expect(blockDropTarget(page.state)).toBe(2);
        dragover();
        expect(blockDropTarget(page.state)).toBe(null);
    });

    it("goes out when the gesture ends, wherever it ends", () => {
        const page = editor("one\ntwo");
        showBlockDropLine(page, 2);
        // `dragend` is dispatched on the element the drag started from — a cell of a table, the
        // sidebar, another pane — and never on this editor. Heard on `document`, it is the one notice
        // that always arrives.
        document.body.dispatchEvent(new Event("dragend", { bubbles: true }));
        expect(blockDropTarget(page.state)).toBe(null);
    });
});
