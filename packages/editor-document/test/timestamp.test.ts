// @vitest-environment jsdom
import { readMoment, timestampCommand, timestampResults } from "../src/editor/timestamp-command";
import { closeTimestampPicker } from "../src/editor/timestamp-picker";
import { livePreview } from "../src/editor/live-preview";
import { slashCommands } from "../src/editor/slash";
import { markdown } from "@codemirror/lang-markdown";
import { EditorState, type Extension } from "@codemirror/state";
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

    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    function editor(doc: string, extensions: Extension[] = []): EditorView {
        view = new EditorView({
            state: EditorState.create({ doc, selection: { anchor: doc.length }, extensions }),
            parent: document.body
        });
        return view;
    }

    function picker(): HTMLElement {
        const root = document.querySelector<HTMLElement>(".cm-note-timepicker");
        expect(root, "the picker is open").not.toBeNull();
        return root!;
    }

    async function type(input: HTMLInputElement, value: string): Promise<void> {
        input.value = value;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        await settle();
    }

    async function press(element: Element | null | undefined): Promise<void> {
        expect(element).toBeTruthy();
        (element as HTMLElement).click();
        await settle();
    }

    it("opens from a bare /time, taking the slash away, and inserts what the words and format say", async () => {
        const current = editor("Call /time");
        timestampCommand.apply(current, 5, current.state.doc.length);
        await settle();
        expect(current.state.doc.toString()).toBe("Call ");

        const root = picker();
        await type(root.querySelector<HTMLInputElement>(".cm-note-timepicker-query")!, "2030-03-04 16:45");
        // The calendar's own date field, showing the day the words named.
        const date = root.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!;
        expect(date.getAttribute("aria-label")).toBe(
            `Date: ${new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric" }).format(new Date(2030, 2, 4))}`
        );
        await press(root.querySelector('[data-format="D"]'));
        expect(root.querySelector('[data-format="D"]')?.getAttribute("aria-checked")).toBe("true");
        await press(root.querySelector('[data-testid="timestamp-insert"]'));

        const written = current.state.doc.toString();
        expect(matchTimestamp(written, 5)).toMatchObject({ time: new Date(2030, 2, 4, 16, 45).getTime(), format: "D" });
        expect(written.endsWith("> ")).toBe(true);
        expect(document.querySelector(".cm-note-timepicker")).toBeNull();
    });

    it("takes an arbitrary time typed into the calendar's time field", async () => {
        const current = editor("");
        timestampCommand.apply(current, 0, 0);
        await settle();
        const root = picker();
        await type(root.querySelector<HTMLInputElement>(".cm-note-timepicker-query")!, "2030-03-04 16:45");
        await type(root.querySelector<HTMLInputElement>('input[aria-label="Time"]')!, "08:47");
        await press(root.querySelector('[data-testid="timestamp-insert"]'));
        expect(matchTimestamp(current.state.doc.toString())?.time).toBe(new Date(2030, 2, 4, 8, 47).getTime());
    });

    it("says so when the words are no date, and Enter still inserts what the fields hold", async () => {
        const current = editor("");
        timestampCommand.apply(current, 0, 0);
        await settle();
        const query = picker().querySelector<HTMLInputElement>(".cm-note-timepicker-query")!;
        await type(query, "2030-03-04 16:45");
        await type(query, "not a date at all");
        expect(query.getAttribute("aria-invalid")).toBe("true");
        query.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
        await settle();
        expect(matchTimestamp(current.state.doc.toString())?.time).toBe(new Date(2030, 2, 4, 16, 45).getTime());
    });

    it("leaves the document alone on Cancel", async () => {
        const current = editor("Call /time");
        timestampCommand.apply(current, 5, current.state.doc.length);
        await settle();
        const cancel = [...picker().querySelectorAll("button")].find(
            (button) => button.textContent?.trim() === "Cancel"
        );
        await press(cancel);
        expect(document.querySelector(".cm-note-timepicker")).toBeNull();
        expect(current.state.doc.toString()).toBe("Call ");
    });

    it("changes a pill in place when it is clicked", async () => {
        const stamp = `<t:${Math.floor(NOW.getTime() / 1000)}:t>`;
        const doc = `Standup ${stamp} daily\n\nnext`;
        const current = editor(doc, [markdown({ extensions: noteMarkdownExtensions }), livePreview(), slashCommands()]);
        const pill = current.dom.querySelector<HTMLElement>("time.note-timestamp.is-editable")!;
        pill.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
        await settle();
        const root = picker();
        expect(root.querySelector('[data-testid="timestamp-insert"]')?.textContent?.trim()).toBe("Update");
        expect(root.querySelector('[data-format="t"]')?.getAttribute("aria-checked")).toBe("true");
        await type(root.querySelector<HTMLInputElement>('input[aria-label="Time"]')!, "11:00");
        await press(root.querySelector('[data-testid="timestamp-insert"]'));

        const written = current.state.doc.toString();
        expect(written.startsWith("Standup <t:")).toBe(true);
        expect(written).toContain("> daily\n");
        expect(matchTimestamp(written, "Standup ".length)?.time).toBe(new Date(2026, 8, 21, 11, 0).getTime());
    });
});
