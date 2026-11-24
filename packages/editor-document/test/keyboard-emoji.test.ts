// @vitest-environment jsdom
import { hostEmoji } from "../src/editor/emoji-complete";
import { keyboardTools } from "../src/editor/keyboard-tools";
import { KEYBOARD_TARGET_EVENT, type KeyboardTarget, type PictureEmoji } from "../src/editor/keyboard-target";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";

const PARROT: PictureEmoji = { name: "partyparrot", src: "/blobs/parrot" };

let view: EditorView | undefined;

afterEach(() => {
    view?.destroy();
    view = undefined;
    document.body.innerHTML = "";
    vi.restoreAllMocks();
    document.documentElement.removeAttribute("data-phone");
});

/** The target an editor offers the phone's keyboard bar when it takes the focus there. */
async function offered(extensions: Extension[]): Promise<KeyboardTarget> {
    document.documentElement.setAttribute("data-phone", "");
    // jsdom's window never has the focus, and CodeMirror asks before it counts its own.
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    let target: KeyboardTarget | undefined;
    document.addEventListener(KEYBOARD_TARGET_EVENT, (event) => {
        target = (event as CustomEvent<KeyboardTarget>).detail;
    });
    const parent = document.createElement("div");
    document.body.append(parent);
    view = new EditorView({ parent, state: EditorState.create({ extensions: [keyboardTools([]), ...extensions] }) });
    view.focus();
    await vi.waitFor(() => expect(target).toBeDefined());
    if (!target) {
        throw new Error("no keyboard target offered");
    }
    return target;
}

describe("the host's own emoji in the keyboard's emoji panel", () => {
    it("hands over what the host finds for a search", async () => {
        const target = await offered([hostEmoji.of((query) => ("partyparrot".includes(query) ? [PARROT] : []))]);
        expect(target.pictureEmoji?.("")).toEqual([PARROT]);
        expect(target.pictureEmoji?.("parr")).toEqual([PARROT]);
        expect(target.pictureEmoji?.("cat")).toEqual([]);
    });

    it("has none in an editor whose host has none", async () => {
        expect((await offered([])).pictureEmoji?.("")).toEqual([]);
    });

    it("inserts a picked one as its shortcode", async () => {
        const target = await offered([hostEmoji.of(() => [PARROT])]);
        target.emoji(PARROT.name);
        expect(view?.state.doc.toString()).toBe(":partyparrot:");
    });
});
