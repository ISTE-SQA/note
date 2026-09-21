// @vitest-environment jsdom
import { readMoment, timestampCommand, timestampResults } from "../src/editor/timestamp-command";
import { closeTimestampPicker, nextQuarter } from "../src/editor/timestamp-picker";
import { livePreview } from "../src/editor/live-preview";
import { slashCommands } from "../src/editor/slash";
import { markdown } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { matchTimestamp, noteMarkdownExtensions } from "@note/editor-model";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/** Monday 2026-09-21, 10:00 local. */
const NOW = new Date(2026, 8, 21, 10, 0, 0);

let view: EditorView | undefined;
afterEach(() => {
    closeTimestampPicker();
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
        const results = timestampResults("tomorrow 3pm", NOW).slice(1);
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

    it("says so when the words are no date, and offers only the picker", () => {
        const results = timestampResults("gibberish", NOW);
        expect(results.map((result) => result.id)).toEqual(["pick"]);
        expect(results[0]!.detail).toContain("gibberish");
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

describe("the timestamp picker", () => {
    // jsdom lays nothing out, and has no `getClientRects` on a text range for `coordsAtPos` to read.
    // Where the picker lands is not what these tests are about.
    beforeEach(() => {
        Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
        Range.prototype.getBoundingClientRect ??= () => new DOMRect();
    });

    function editor(doc: string): EditorView {
        view = new EditorView({
            state: EditorState.create({ doc, selection: { anchor: doc.length } }),
            parent: document.body
        });
        return view;
    }

    function picker(): HTMLElement {
        const root = view!.dom.querySelector<HTMLElement>(".cm-note-timepicker");
        expect(root).not.toBeNull();
        return root!;
    }

    function press(root: HTMLElement, selector: string, text?: string): void {
        const buttons = [...root.querySelectorAll<HTMLButtonElement>(selector)];
        const button = text === undefined ? buttons[0] : buttons.find((each) => each.textContent === text);
        expect(button, `${selector} ${text ?? ""}`).toBeDefined();
        button!.click();
    }

    it("opens from a bare /time, taking the slash away, and inserts what was picked", () => {
        const current = editor("Call /time");
        timestampCommand.apply(current, 5, current.state.doc.length);
        expect(current.state.doc.toString()).toBe("Call ");

        const root = picker();
        // A day in the grid, an hour and a minute, then the relative format.
        const target = new Date(nextQuarter());
        target.setDate(15);
        press(root, ".cm-note-timepicker-day:not(.is-outside)", "15");
        (root.querySelector<HTMLButtonElement>('[data-hour="14"]') as HTMLButtonElement).click();
        (root.querySelector<HTMLButtonElement>('[data-minute="30"]') as HTMLButtonElement).click();
        (root.querySelector<HTMLButtonElement>('[data-format="D"]') as HTMLButtonElement).click();
        expect(root.querySelector('[data-format="D"]')?.getAttribute("aria-checked")).toBe("true");
        press(root, ".cm-note-timepicker-insert");

        const written = current.state.doc.toString();
        const match = matchTimestamp(written, 5);
        target.setHours(14, 30, 0, 0);
        expect(match).toMatchObject({ time: target.getTime(), format: "D" });
        expect(written.endsWith("> ")).toBe(true);
        expect(current.dom.querySelector(".cm-note-timepicker")).toBeNull();
    });

    it("reads typed words into the month and the clock", () => {
        const current = editor("");
        timestampCommand.apply(current, 0, 0);
        const root = picker();
        const query = root.querySelector<HTMLInputElement>(".cm-note-timepicker-query")!;
        query.value = "2030-03-04 16:45";
        query.dispatchEvent(new Event("input"));
        expect(root.querySelector(".cm-note-timepicker-caption")?.textContent).toBe(
            new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" }).format(new Date(2030, 2, 1))
        );
        expect(root.querySelector(".cm-note-timepicker-day.is-selected")?.textContent).toBe("4");
        expect(root.querySelector<HTMLInputElement>(".cm-note-timepicker-exact")!.value).toBe("16:45");

        query.value = "not a date at all";
        query.dispatchEvent(new Event("input"));
        expect(query.getAttribute("aria-invalid")).toBe("true");
        // Enter in the field inserts what the picker still holds.
        query.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        expect(matchTimestamp(current.state.doc.toString())?.time).toBe(new Date(2030, 2, 4, 16, 45).getTime());
    });

    it("leaves the document alone on Escape", () => {
        const current = editor("Call /time");
        timestampCommand.apply(current, 5, current.state.doc.length);
        picker().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        expect(current.dom.querySelector(".cm-note-timepicker")).toBeNull();
        expect(current.state.doc.toString()).toBe("Call ");
    });

    it("changes a pill in place when it is clicked", () => {
        const stamp = `<t:${Math.floor(NOW.getTime() / 1000)}:t>`;
        const doc = `Standup ${stamp} daily\n\nnext`;
        view = new EditorView({
            state: EditorState.create({
                doc,
                selection: { anchor: doc.length },
                extensions: [markdown({ extensions: noteMarkdownExtensions }), livePreview(), slashCommands()]
            }),
            parent: document.body
        });
        const pill = view.dom.querySelector<HTMLElement>("time.note-timestamp.is-editable")!;
        pill.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
        const root = picker();
        expect(root.querySelector(".cm-note-timepicker-insert")?.textContent).toBe("Update");
        expect(root.querySelector('[data-format="t"]')?.getAttribute("aria-checked")).toBe("true");
        (root.querySelector<HTMLButtonElement>('[data-hour="11"]') as HTMLButtonElement).click();
        press(root, ".cm-note-timepicker-insert");

        const written = view.state.doc.toString();
        expect(written.startsWith("Standup <t:")).toBe(true);
        expect(written).toContain("> daily\n");
        expect(matchTimestamp(written, "Standup ".length)?.time).toBe(new Date(2026, 8, 21, 11, 0).getTime());
    });
});
