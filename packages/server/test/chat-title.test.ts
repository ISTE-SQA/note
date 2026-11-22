import { describe, expect, it } from "vitest";
import { firstPromptTitle } from "../src/agent/chats.js";
import { cleanTitle } from "../src/agent/runtime/chat-title.js";

/** What a model's title is tidied into, and what a chat is called before the model is asked. */
describe("a conversation's name", () => {
    it("tidies what a model wraps a title in", () => {
        expect(cleanTitle('"Milk reminder."')).toBe("Milk reminder");
        expect(cleanTitle("Title: **Quarterly numbers**")).toBe("Quarterly numbers");
        expect(cleanTitle("\n  „Umzug planen“  \nsecond line")).toBe("Umzug planen");
        expect(cleanTitle("   ")).toBe("");
        expect(cleanTitle("word ".repeat(40)).length).toBeLessThanOrEqual(80);
    });

    it("is the first line of the first prompt until then, without a reference's uuid", () => {
        expect(firstPromptTitle("hey, quick one\nmore")).toBe("hey, quick one");
        expect(firstPromptTitle("x".repeat(70))).toBe(`${"x".repeat(60)}…`);
    });
});
