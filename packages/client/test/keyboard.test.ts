import { keyboardTracker } from "@/lib/keyboard-tracker";
import { describe, expect, it } from "vitest";

describe("keyboardTracker", () => {
    it("reads a viewport well short of its tallest, while typing, as the keyboard", () => {
        const track = keyboardTracker();
        expect(track({ width: 412, height: 915, editing: false }).open).toBe(false);
        expect(track({ width: 412, height: 915, editing: true }).open).toBe(false);
        expect(track({ width: 412, height: 560, editing: true }).open).toBe(true);
        expect(track({ width: 412, height: 915, editing: true }).open).toBe(false);
    });

    it("does not take an address bar collapsing, or a short viewport with nothing focused, for one", () => {
        const track = keyboardTracker();
        track({ width: 412, height: 859, editing: false });
        expect(track({ width: 412, height: 915, editing: true }).open).toBe(false);
        expect(track({ width: 412, height: 859, editing: true }).open).toBe(false);
        expect(track({ width: 412, height: 560, editing: false }).open).toBe(false);
    });

    it("starts over when the phone is turned", () => {
        const track = keyboardTracker();
        track({ width: 412, height: 915, editing: false });
        // Landscape is shorter than portrait was, and that is not a keyboard.
        expect(track({ width: 915, height: 412, editing: true }).open).toBe(false);
        expect(track({ width: 915, height: 200, editing: true }).open).toBe(true);
    });
});
