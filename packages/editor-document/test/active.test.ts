import { activeUnit } from "../src/editor/active";
import { markdown } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { noteMarkdownExtensions } from "@note/editor-model";
import { describe, expect, it } from "vitest";

/**
 * What reveals together (ADR 0001): the range live preview treats as one thing.
 *
 * Every construct asks about *itself* — the `-` of a bullet asks whether the thing at its own offset
 * is being edited — so what decides whether a marker shows is whether the caret falls inside the unit
 * that marker belongs to. `reveals` below is that question, and is `lineIsActive` with the focus half
 * (view state, checked in a browser) taken out.
 */

const language = markdown({ extensions: noteMarkdownExtensions });

/** Does the markup at `markup` show while the caret is at `caret`? */
function reveals(doc: string, markup: number, caret: number): boolean {
    const unit = activeUnit(EditorState.create({ doc, extensions: [language] }), markup);
    return caret >= unit.from && caret <= unit.to;
}

const at = (doc: string, text: string): number => doc.indexOf(text);

describe("a wrapped list item is one thing", () => {
    const doc =
        "- A rate limit keyed by address is one rate limit for\n" +
        "  every worker on the machine.\n" +
        "- Focus restoration is the quiet source of half of it.\n";

    it("shows the bullet while the caret is on the item's second line", () => {
        // The `-` is the paragraph's *sibling*, so the walk from it met no block and fell through to
        // its own line: the second line revealed its source while the bullet a centimetre away
        // stayed a bullet.
        expect(reveals(doc, 0, at(doc, "every worker"))).toBe(true);
    });

    it("shows it from the item's first line too, which always worked", () => {
        expect(reveals(doc, 0, at(doc, "keyed by"))).toBe(true);
    });

    it("leaves the next item's bullet alone: a list is not a unit", () => {
        expect(reveals(doc, at(doc, "- Focus"), at(doc, "every worker"))).toBe(false);
    });

    it("does the same for a task item, which has no paragraph at all", () => {
        const task = "- [ ] ring the registrar about the\n  form that came back\n";
        expect(reveals(task, 0, at(task, "form that"))).toBe(true);
        expect(reveals(task, at(task, "[ ]"), at(task, "form that"))).toBe(true);
    });

    it("leaves an outer item rendered while a nested one is edited", () => {
        const nested = "- outer item\n    - inner item written\n      across two lines\n";
        expect(reveals(nested, 0, at(nested, "across two"))).toBe(false);
        expect(reveals(nested, at(nested, "- inner"), at(nested, "across two"))).toBe(true);
    });
});

describe("what was already true stays true", () => {
    it("reveals a hard-wrapped paragraph whole", () => {
        const doc = "One sentence, written\nacross two source lines.\n\nAnother paragraph.\n";
        expect(reveals(doc, 0, at(doc, "across two"))).toBe(true);
        expect(reveals(doc, at(doc, "Another"), at(doc, "across two"))).toBe(false);
    });

    it("reveals a quote whole, including a list inside it", () => {
        const doc = "> quoted\n> - an item in the quote\n";
        expect(reveals(doc, 0, at(doc, "an item"))).toBe(true);
    });

    it("keeps a heading to its own line", () => {
        const doc = "# A heading\n\ntext\n";
        expect(reveals(doc, 0, at(doc, "text"))).toBe(false);
        expect(reveals(doc, 0, 4)).toBe(true);
    });
});
