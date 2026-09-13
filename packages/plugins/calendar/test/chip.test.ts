import { chipClass, chipTimeClass, CANCELLED_TITLE, CHIP_TITLE } from "../src/lib/chip.js";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * **Every utility a chip asks for has to exist**, which is a claim about the *source text* of
 * `chip.ts` and not about the strings it returns.
 *
 * Tailwind never runs this file. It scans it, pulls out anything that looks like a class name and
 * emits a rule for each — so a class assembled at runtime out of a constant and a prefix is a class
 * it has never seen, and the rule is simply not in the stylesheet. That is not a hypothetical: the
 * chip radius was `` `rounded-l-${RADIUS}` `` for months, and every bar in the month's lanes and
 * every chip in the week's all-day band had square corners. Nothing failed. The class list was right,
 * the template was right, and the one thing that was wrong was invisible from here.
 *
 * So the test is the invariant rather than the instance: whatever `chipClass` produces, in any state,
 * has to appear **verbatim** in the file that produces it. A future constant holding half a class
 * name fails this the moment it is used.
 */

const source = readFileSync(new URL("../src/lib/chip.ts", import.meta.url), "utf8");

/** Every state the chip has, since the class list differs per branch. */
const states = [
    {},
    { filled: true },
    { lane: true },
    { lane: true, filled: true },
    { lane: true, continuesBefore: true },
    { lane: true, continuesAfter: true },
    { lane: true, continuesBefore: true, continuesAfter: true },
    { pending: true },
    { pending: true, filled: true },
    { lane: true, pending: true, filled: true },
    { cancelled: true },
    { cancelled: true, filled: true },
    { lane: true, cancelled: true },
    { lane: true, cancelled: true, filled: true },
    { lane: true, cancelled: true, filled: true, continuesBefore: true }
];

describe("a chip's classes", () => {
    it.each(states.map((state) => [JSON.stringify(state), state] as const))(
        "are all written out in the source, for %s",
        (_label, state) => {
            for (const utility of chipClass(state).split(" ")) {
                expect(source, `${utility} is assembled rather than written`).toContain(utility);
            }
        }
    );

    it("rounds both ends, which is the case that was broken", () => {
        expect(chipClass({ lane: true })).toContain("rounded-l-[calc(var(--radius)-4px)]");
        expect(chipClass({ lane: true })).toContain("rounded-r-[calc(var(--radius)-4px)]");
        expect(chipClass()).toContain("rounded-l-[calc(var(--radius)-4px)]");
    });

    it("squares the end a run is cut at, and only that end", () => {
        const cut = chipClass({ lane: true, continuesBefore: true });
        expect(cut).toContain("rounded-l-none");
        expect(cut).not.toContain("rounded-l-[");
        expect(cut).toContain("rounded-r-[calc(var(--radius)-4px)]");
    });

    it("names one class per property, whatever the state", () => {
        for (const state of states) {
            const rounding = chipClass(state)
                .split(" ")
                .filter((utility) => utility.startsWith("rounded-l"));
            expect(rounding, JSON.stringify(state)).toHaveLength(1);
        }
    });

    /*
     * A cancelled event is drawn as not happening, and the two halves of that are the grey and the
     * line through it. Asserted as "not the calendar's colour" rather than as an exact background,
     * because the shade is a design decision and the absence of `bg-primary` is the point: a chip
     * that kept the fill would be indistinguishable from a meeting that is still on.
     */
    it("greys a cancelled event and strikes it through, in both shapes", () => {
        for (const state of [{ cancelled: true }, { cancelled: true, filled: true }, { lane: true, cancelled: true }]) {
            const cancelled = chipClass(state);
            expect(cancelled, JSON.stringify(state)).toContain("line-through");
            expect(cancelled, JSON.stringify(state)).toContain("text-muted-foreground");
            expect(cancelled, JSON.stringify(state)).not.toContain("bg-primary");
        }
    });

    /*
     * The dashed ring says "not saved yet", and a draft is never cancelled — nothing has been called
     * off that was never sent. If the two states ever did meet, the drag has to win: what a person is
     * making right now is the thing on screen they are looking at.
     */
    it("draws a draft as a draft even if it somehow claims to be cancelled", () => {
        expect(chipClass({ pending: true, cancelled: true })).toContain("outline-dashed");
        expect(chipClass({ pending: true, cancelled: true })).not.toContain("line-through");
    });

    it("keeps the other exports scannable too", () => {
        for (const utility of [
            ...chipTimeClass(true).split(" "),
            ...chipTimeClass(false).split(" "),
            ...CHIP_TITLE.split(" "),
            ...CANCELLED_TITLE.split(" ")
        ]) {
            expect(source).toContain(utility);
        }
    });

    /*
     * The same two facts one level out — an embed in a page, a search result, an agenda row. It has to
     * *be* the chip's drawing rather than resemble it: a reader who learned what a struck-through grey
     * appointment means in their week is owed the same sentence in a chat message.
     */
    it("says the same thing outside a grid as inside one", () => {
        expect(CANCELLED_TITLE).toContain("line-through");
        expect(CANCELLED_TITLE).toContain("text-muted-foreground");
        // And no fill: there are no lanes out here for one to mean anything against.
        expect(CANCELLED_TITLE).not.toContain("bg-");
    });

    /*
     * The entry whose card is open stays marked while the card is up. Inside the chip, because the
     * chip and its lane both clip — and never on a draft, whose dashed outline is its whole message.
     */
    it("marks the entry whose card is open in the theme colour, and only that one", () => {
        expect(chipClass({ selected: true })).toContain("ring-brand");
        expect(chipClass({ selected: true })).toContain("bg-[var(--brand-tint)]");
        expect(chipClass({})).not.toContain("brand");
        // A filled bar turns the theme colour rather than growing a ring nobody can see against the fill.
        expect(chipClass({ filled: true, selected: true })).toContain("bg-brand");
        expect(chipClass({ filled: true, selected: true })).not.toContain("ring-");
        expect(chipClass({ filled: true })).toContain("bg-primary");
        expect(chipClass({ filled: true })).not.toContain("brand");
        expect(chipClass({ pending: true, selected: true })).not.toContain("ring-");
        for (const utility of [
            ...chipClass({ selected: true }).split(" "),
            ...chipClass({ filled: true, selected: true }).split(" ")
        ]) {
            expect(source).toContain(utility);
        }
    });
});
