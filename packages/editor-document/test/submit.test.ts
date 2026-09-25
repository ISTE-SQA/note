// @vitest-environment jsdom
import { sendOnEnter } from "../src/editor/submit";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";

/**
 * Return in a composer: the message on a desk, a line on a phone (2026-09-25). A phone's keyboard has
 * no Shift-Return, so sending on Return left nobody a way to write a second line.
 */

let view: EditorView | undefined;

afterEach(() => {
    view?.destroy();
    view = undefined;
    document.documentElement.removeAttribute("data-phone");
});

function composer(sent: string[]): EditorView {
    view = new EditorView({
        state: EditorState.create({ doc: "hello", extensions: [sendOnEnter((text) => sent.push(text))] })
    });
    return view;
}

function enter(view: EditorView): void {
    view.contentDOM.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, bubbles: true, cancelable: true })
    );
}

describe("sendOnEnter", () => {
    it("sends on Return and labels the key as send", () => {
        const sent: string[] = [];
        const view = composer(sent);
        enter(view);
        expect(sent).toEqual(["hello"]);
        expect(view.contentDOM.getAttribute("enterkeyhint")).toBe("send");
    });

    it("leaves Return to the editor on the phone shell, where the button sends", () => {
        document.documentElement.setAttribute("data-phone", "");
        const sent: string[] = [];
        const view = composer(sent);
        enter(view);
        expect(sent).toEqual([]);
        expect(view.contentDOM.getAttribute("enterkeyhint")).toBe("enter");
    });
});
