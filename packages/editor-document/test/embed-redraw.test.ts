// @vitest-environment jsdom
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { EmbedWidget } from "../src/editor/widgets.js";

/**
 * One widget drawn twice, as CodeMirror does when it redraws a line live preview did not change
 * (reported 2026-11-24: a reference badge went blank while a container was dragged over its page).
 */

const id = "01a12345-0000-7000-8000-000000000002";

let view: EditorView | undefined;

afterEach(() => {
    view?.destroy();
    view = undefined;
});

describe("an embed drawn twice by one widget", () => {
    it("tears down only the mount of the DOM that is destroyed", async () => {
        view = new EditorView({ state: EditorState.create({ doc: "" }), parent: document.body });
        const disposed: string[] = [];
        let mounts = 0;
        const render = (_id: string, host: HTMLElement): Promise<() => void> => {
            const name = `mount ${++mounts}`;
            host.dataset.mount = name;
            return Promise.resolve(() => disposed.push(name));
        };
        const widget = new EmbedWidget({ containerId: id, mode: "link" }, render, false);

        const first = widget.toDOM(view);
        const second = widget.toDOM(view);
        widget.destroy(first);
        await Promise.resolve();
        await Promise.resolve();

        expect(disposed).toEqual(["mount 1"]);

        widget.destroy(second);
        await Promise.resolve();
        await Promise.resolve();
        expect(disposed).toEqual(["mount 1", "mount 2"]);
    });
});
