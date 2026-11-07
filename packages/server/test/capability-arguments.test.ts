import { describe, expect, it } from "vitest";
import { argumentsInWords } from "../src/agent/operations/plugins.js";

describe("a capability's arguments in its approval question", () => {
    it("says what this call will do, readably", () => {
        expect(
            argumentsInWords({
                draftId: "d1",
                presses: [{ control: "config/mode", value: "single" }, { control: "Add a choice" }]
            })
        ).toBe("draftId: d1 · presses: control: config/mode, value: single; control: Add a choice");
        expect(argumentsInWords({})).toBe("");
    });

    it("stays a sentence", () => {
        expect(argumentsInWords({ text: "x".repeat(2000) }).length).toBe(600);
    });
});
