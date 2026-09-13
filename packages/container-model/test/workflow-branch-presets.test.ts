import { branchPresets, evaluate, templateKeyOf, truthy } from "../src/index.js";
import { describe, expect, it } from "vitest";

/** "Filter by priority" (ADR 0153): each menu choice lets through exactly what its label says. */

const priority = branchPresets.find((preset) => preset.id === "priority")!;
const passes = (choice: string): string[] =>
    ["", "low", "medium", "high"].filter((value) =>
        truthy(evaluate(priority.choices.find((candidate) => candidate.id === choice)!.condition, { value }))
    );

describe("the priority filter", () => {
    it("starts at its first choice", () => {
        expect(priority.condition).toBe(priority.choices[0]!.condition);
    });

    it("lets through what each choice names", () => {
        expect(passes("high")).toEqual(["high"]);
        expect(passes("medium")).toEqual(["medium", "high"]);
        expect(passes("low")).toEqual(["low", "medium", "high"]);
        expect(passes("none")).toEqual([""]);
    });

    it("is its own picker row, and a plain branch is still a branch", () => {
        expect(templateKeyOf({ kind: "branch", config: { preset: "priority", condition: "" } })).toBe(
            "branch:priority"
        );
        expect(templateKeyOf({ kind: "branch", config: { condition: "value" } })).toBe("branch");
    });
});
