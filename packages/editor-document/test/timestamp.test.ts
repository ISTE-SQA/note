// @vitest-environment jsdom
import { readMoment, timestampResults } from "../src/editor/timestamp-command";
import { livePreview } from "../src/editor/live-preview";
import { slashCommands } from "../src/editor/slash";
import { markdown } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { matchTimestamp, noteMarkdownExtensions } from "@note/editor-model";
import { afterEach, describe, expect, it } from "vitest";

/** Monday 2026-09-21, 10:00 local. */
const NOW = new Date(2026, 8, 21, 10, 0, 0);

let view: EditorView | undefined;
afterEach(() => {
    view?.destroy();
    view = undefined;
});

describe("/time", () => {
    it("reads the words people write, in English and German, forward in time", () => {
        expect(readMoment("", NOW)).toBe(NOW.getTime());
        expect(readMoment("tomorrow 3pm", NOW)).toBe(new Date(2026, 8, 22, 15).getTime());
        expect(readMoment("friday 10:00", NOW)).toBe(new Date(2026, 8, 25, 10).getTime());
        expect(readMoment("in 2 hours", NOW)).toBe(new Date(2026, 8, 21, 12).getTime());
        expect(readMoment("morgen 15 Uhr", NOW)).toBe(new Date(2026, 8, 22, 15).getTime());
        expect(readMoment("gibberish", NOW)).toBeNull();
    });

    it("offers the moment in every format, as each will look, and inserts RocketChat's markup", () => {
        const results = timestampResults("tomorrow 3pm", NOW);
        expect(results.map((result) => result.id)).toEqual(["f", "R", "t", "d", "D", "T", "F"]);
        expect(results[0]).toMatchObject({
            label: new Date(2026, 8, 22, 15).toLocaleString(undefined, { dateStyle: "full", timeStyle: "short" }),
            detail: "Full date and time"
        });
        expect(results[1]!.label).toBe("tomorrow");

        view = new EditorView({ state: EditorState.create({ doc: "Call /time tomorrow 3pm" }) });
        results[1]!.apply(view, 5, view.state.doc.length);
        const written = view.state.doc.toString();
        expect(written).toMatch(/^Call <t:2026-09-22T\d\d:00:00\.000\+00:00:R> $/);
        expect(matchTimestamp(written, 5)?.time).toBe(new Date(2026, 8, 22, 15).getTime());
        expect(view.state.selection.main.head).toBe(written.length);
    });

    it("says so when the words are no date, and inserts nothing", () => {
        const [result] = timestampResults("gibberish", NOW);
        expect(result!.label).toContain("gibberish");
        view = new EditorView({ state: EditorState.create({ doc: "/time gibberish" }) });
        result!.apply(view, 0, view.state.doc.length);
        expect(view.state.doc.toString()).toBe("/time gibberish");
    });

    // Only the unfocused half: the line being edited shows the source when the editor has focus
    // (`active.ts`), which jsdom does not give one.
    it("draws the words on a line nobody is editing", () => {
        const doc = `Standup <t:${Math.floor(NOW.getTime() / 1000)}:t>\n\nnext`;
        view = new EditorView({
            state: EditorState.create({
                doc,
                selection: { anchor: doc.length },
                extensions: [markdown({ extensions: noteMarkdownExtensions }), livePreview(), slashCommands()]
            }),
            parent: document.body
        });
        const chip = view.dom.querySelector("time.note-timestamp");
        expect(chip?.textContent).toBe(NOW.toLocaleTimeString(undefined, { timeStyle: "short" }));
        expect(chip?.getAttribute("datetime")).toBe(NOW.toISOString());
        // The shell's tooltip, as on every other timestamp (`@note/ui`'s `RelativeTime`).
        expect(chip?.getAttribute("data-tip")).toBe(NOW.toLocaleString());
        expect(chip?.hasAttribute("title")).toBe(false);
        expect(view.dom.textContent).not.toContain("<t:");
    });
});
