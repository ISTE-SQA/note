// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://note.example/" }
//
// A host with a dot in it, deliberately: GFM only linkifies a bare URL whose domain has one, so
// jsdom's default `localhost:3000` would make the bare-URL cases below test nothing at all.
import { activeUnit, trackFocus } from "../src/editor/active";
import { livePreview } from "../src/editor/live-preview";
import { markdown } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { noteMarkdownExtensions } from "@note/editor-model";
import { afterEach, describe, expect, it, vi } from "vitest";

const language = markdown({ extensions: noteMarkdownExtensions });
const id = "019ff718-3a5e-7524-b39a-4ff21aeeb9d8";

/**
 * A markdown link to a container draws as a badge and not as underlined text (ADR 0176).
 *
 * The reported defect is one sentence — "I have links (underlined text) that go to some container in
 * the system, I do not want that, I want these badges instead" — and its whole surface is which of
 * two decorations live preview chooses. So that is what is asserted: `.cm-note-link` is the underline,
 * a mounted embed host is the badge, and no test here is about what the badge looks like once the
 * shell has drawn it.
 */
function mount(doc: string) {
    const embed = vi.fn(() => Promise.resolve(() => {}));
    const view = new EditorView({
        state: EditorState.create({ doc, extensions: [language, trackFocus(), livePreview({ embed })] }),
        parent: document.body
    });
    return { view, embed };
}

afterEach(() => {
    document.body.innerHTML = "";
});

describe("a link to a container in the editor", () => {
    it("draws as a badge rather than as a link", () => {
        const { view, embed } = mount(`Filed under [Trip plan](/c/${id}) today.`);
        expect(view.dom.querySelector(".cm-note-link")).toBeNull();
        expect(embed).toHaveBeenCalledWith(id, expect.anything(), expect.objectContaining({ mode: "reference" }));
        view.destroy();
    });

    it("asks for a reference even alone in a paragraph, where the rendered view makes an embed", () => {
        // Deliberate divergence from `render/nodes.ts`: a page holding a lone link to itself would
        // mount itself for ever, and unlike `!embed[…]` a link can be typed or pasted with nobody to
        // ask whether it may be embedded.
        const { view, embed } = mount(`[Trip plan](/c/${id})`);
        expect(embed).toHaveBeenCalledWith(id, expect.anything(), expect.objectContaining({ mode: "reference" }));
        view.destroy();
    });

    it("draws a bare container URL as a badge too", () => {
        // How one arrives from the address bar. GFM linkifies it into a lone `URL` node with no label
        // in front of it, which is a different shape from `[label](url)` and was reaching neither the
        // badge rule nor the screen.
        const { view, embed } = mount(`Filed under ${window.location.origin}/c/${id} today.`);
        expect(embed).toHaveBeenCalledWith(id, expect.anything(), expect.objectContaining({ mode: "reference" }));
        view.destroy();
    });

    it("draws an angle-bracket container URL as a badge too", () => {
        const { view, embed } = mount(`Filed under <${window.location.origin}/c/${id}> today.`);
        expect(embed).toHaveBeenCalledWith(id, expect.anything(), expect.objectContaining({ mode: "reference" }));
        view.destroy();
    });

    it("leaves a link to anywhere else a link", () => {
        const { view, embed } = mount("Read [the guide](https://example.com/guide) first.");
        expect(view.dom.querySelector(".cm-note-link")).not.toBeNull();
        expect(embed).not.toHaveBeenCalled();
        view.destroy();
    });

    it("leaves a link to another instance's container a link", () => {
        const { view, embed } = mount(`See [theirs](https://note.other.example/c/${id}).`);
        expect(view.dom.querySelector(".cm-note-link")).not.toBeNull();
        expect(embed).not.toHaveBeenCalled();
        view.destroy();
    });

    /**
     * Giving the source back while the paragraph is being edited is the other half of this, and it is
     * **checked in a browser** — `e2e/documents.spec.ts` → "draws a link to a container as a badge".
     * `lineIsActive` requires the view to be focused, which is view state jsdom does not have; the
     * comment at the top of `active.test.ts` is the same limit met from the other side.
     */
    /**
     * A bare URL is its own text, and hiding it left a gap where every bare URL in every document
     * stood — container or not. Found while fixing the badge rule above; see ADR 0176.
     */
    it("keeps a bare URL to anywhere else on screen, as a link", () => {
        const doc = "Bare https://example.com/x here.";
        const { view, embed } = mount(doc);
        expect(view.dom.querySelector(".cm-note-link")?.textContent).toBe("https://example.com/x");
        expect(view.dom.textContent).toContain("https://example.com/x");
        expect(embed).not.toHaveBeenCalled();
        view.destroy();
    });

    it("still hides the url behind a label, which is what makes a link render", () => {
        const { view } = mount("Read [the guide](https://example.com/guide) first.");
        expect(view.dom.textContent).not.toContain("https://example.com/guide");
        expect(view.dom.textContent).toContain("Read the guide first.");
        view.destroy();
    });

    it("asks the same question of the reveal rule that every other construct does", () => {
        const doc = `Filed under [Trip plan](/c/${id}) today.`;
        const unit = activeUnit(EditorState.create({ doc, extensions: [language] }), doc.indexOf("[Trip"));
        // A caret anywhere in the sentence is inside the link's unit, so the source comes back.
        expect(unit.from).toBe(0);
        expect(unit.to).toBe(doc.length);
    });
});
