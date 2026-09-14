import { LoroDoc } from "loro-crdt";
import { describe, expect, it } from "vitest";
import { lineAt, minimalSplice, planEdits } from "../src/containers/text-edits.js";

/**
 * Changing part of a markdown body (`containers/text-edits.ts`, ADR 0159).
 *
 * The reported failure these exist for: asked to change an embed's mode in a document, the agent could
 * not see the embed in what it had read and had no way to change one line of a page without sending
 * the whole page back. The planner is the half that decides what changes; these pin down that it
 * refuses to guess.
 */
const page = [
    "# Trip",
    "",
    "Packing list below.",
    "",
    "!embed[01a00000-0000-7000-8000-000000000001]{mode=link}",
    "",
    "- tent",
    "- tent pegs"
].join("\n");

describe("planning edits", () => {
    it("changes exactly the text asked for and nothing else", () => {
        const plan = planEdits(page, [{ find: "{mode=link}", replace: "{mode=embed}" }]);
        expect(plan.ok).toBe(true);
        if (plan.ok) {
            expect(plan.result).toBe(page.replace("{mode=link}", "{mode=embed}"));
            expect(lineAt(plan.result, plan.changed[0]!.from)).toBe(5);
        }
    });

    it("refuses a find that matches more than once, and says where", () => {
        const plan = planEdits(page, [{ find: "- tent", replace: "- stove" }]);
        expect(plan).toEqual({ ok: false, error: expect.stringContaining("occurs 2 times (lines 7, 8)") });
    });

    it("changes every occurrence when asked to", () => {
        const plan = planEdits(page, [{ find: "tent", replace: "tarp", all: true }]);
        expect(plan.ok && plan.result.endsWith("- tarp\n- tarp pegs")).toBe(true);
    });

    it("applies a list in order, and refuses all of it when one does not match", () => {
        const good = planEdits(page, [
            { find: "Packing list below.", replace: "Packing list:" },
            { find: "Packing list:", replace: "What to bring:" }
        ]);
        expect(good.ok && good.result.includes("What to bring:")).toBe(true);

        const bad = planEdits(page, [
            { find: "Packing list below.", replace: "Packing list:" },
            { find: "sleeping bag", replace: "quilt" }
        ]);
        expect(bad).toEqual({ ok: false, error: expect.stringMatching(/^Edit 2 of 2: /) });
    });

    it("says what went wrong when a find was copied with its line numbers or its whitespace changed", () => {
        expect(planEdits(page, [{ find: "3│ Packing list below.", replace: "x" }])).toEqual({
            ok: false,
            error: expect.stringContaining("line numbers")
        });
        expect(planEdits(page, [{ find: "Packing   list below.", replace: "x" }])).toEqual({
            ok: false,
            error: expect.stringContaining("spaces and line breaks are ignored")
        });
    });
});

describe("the smallest splice", () => {
    it("keeps the common beginning and end", () => {
        expect(minimalSplice("alpha beta gamma", "alpha BETA gamma")).toEqual({ at: 6, remove: 4, insert: "BETA" });
        expect(minimalSplice("same", "same")).toEqual({ at: 4, remove: 0, insert: "" });
        expect(minimalSplice("", "new")).toEqual({ at: 0, remove: 0, insert: "new" });
    });

    it("never splits an emoji, which Loro would refuse", () => {
        // 😀 and 😃 share their high surrogate; a splice after it would be half a character.
        const before = "a😀b";
        const after = "a😃b";
        const step = minimalSplice(before, after);
        expect(step).toEqual({ at: 1, remove: 2, insert: "😃" });

        const doc = new LoroDoc();
        const text = doc.getText("content");
        text.insert(0, before);
        text.delete(step.at, step.remove);
        text.insert(step.at, step.insert);
        expect(text.toString()).toBe(after);
    });
});
