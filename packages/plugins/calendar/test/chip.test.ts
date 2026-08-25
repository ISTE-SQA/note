import { chipClass, chipTimeClass, CHIP_TITLE } from "../src/lib/chip.js";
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
    { lane: true, pending: true, filled: true }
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

    it("keeps the other two exports scannable too", () => {
        for (const utility of [
            ...chipTimeClass(true).split(" "),
            ...chipTimeClass(false).split(" "),
            ...CHIP_TITLE.split(" ")
        ]) {
            expect(source).toContain(utility);
        }
    });
});
