// @vitest-environment jsdom
import { trackFocus } from "../src/editor/active";
import { livePreview } from "../src/editor/live-preview";
import { markdown } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { noteMarkdownExtensions } from "@note/editor-model";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const language = markdown({ extensions: noteMarkdownExtensions });
const id = "019ff718-3a5e-7524-b39a-4ff21aeeb9d8";
const reference = `!embed[${id}]{mode=link}`;
const embed = `!embed[${id}]{mode=embed}`;

/**
 * A reference's right-click menu (`reference-menu.ts`): the way back from "Turn into a reference",
 * which a badge in a sentence had no gesture for. Driven as a person would: a right-click on the badge
 * the editor drew, then a click on the item in the menu it opened.
 */
function mount(doc: string, readOnly = false): EditorView {
    const extensions = [language, trackFocus(), livePreview({ embed: vi.fn(() => Promise.resolve(() => {})) })];
    return new EditorView({
        state: EditorState.create({ doc, extensions: [...extensions, EditorState.readOnly.of(readOnly)] }),
        parent: document.body
    });
}

/** Right-clicks the first badge and returns the menu's buttons by label. */
function rightClick(view: EditorView): Map<string, HTMLButtonElement> {
    const badge = view.dom.querySelector<HTMLElement>(`.cm-note-embed[data-note-embed="${id}"]`);
    expect(badge).not.toBeNull();
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 });
    badge!.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    const buttons = [...document.querySelectorAll<HTMLButtonElement>("button")];
    return new Map(buttons.map((button) => [button.textContent?.trim() ?? "", button]));
}

beforeAll(() => {
    // A reference made an embed is a card, which watches its own size; jsdom has nothing to watch with.
    globalThis.ResizeObserver ??= class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
    } as unknown as typeof ResizeObserver;
});

afterEach(() => {
    document.body.innerHTML = "";
});

describe("a reference's right-click menu", () => {
    it("turns a reference alone on its line into an embed in place", () => {
        const view = mount(`before\n\n${reference}\n\nafter`);
        rightClick(view).get("Turn into an embed")!.click();
        expect(view.state.doc.toString()).toBe(`before\n\n${embed}\n\nafter`);
        view.destroy();
    });

    it("moves a reference in a sentence out to a card after it, without leaving a double space", () => {
        const view = mount(`see ${reference} for details`);
        rightClick(view).get("Turn into an embed")!.click();
        expect(view.state.doc.toString()).toBe(`see for details\n${embed}\n`);
        view.destroy();
    });

    it("turns a link to a container into an embed too", () => {
        const view = mount(`see [Trip plan](/c/${id}) now`);
        rightClick(view).get("Turn into an embed")!.click();
        expect(view.state.doc.toString()).toBe(`see now\n${embed}\n`);
        view.destroy();
    });

    it("removes a reference and one of the spaces around it", () => {
        const view = mount(`see ${reference} for details`);
        rightClick(view).get("Remove")!.click();
        expect(view.state.doc.toString()).toBe("see for details");
        view.destroy();
    });

    it("offers nothing to do on a read-only page", () => {
        const view = mount(`see ${reference} now`, true);
        const items = rightClick(view);
        expect(items.get("Turn into an embed")!.disabled).toBe(true);
        expect(items.get("Remove")!.disabled).toBe(true);
        view.destroy();
    });
});
