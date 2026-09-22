import { describe, expect, it } from "vitest";
import { parseCost } from "../src/network-cost.js";

describe("the connection's cost", () => {
    it("reads Windows' cost types", () => {
        expect(parseCost("win32", "Fixed")).toBe(true);
        expect(parseCost("win32", "Variable")).toBe(true);
        expect(parseCost("win32", "Unrestricted")).toBe(false);
        expect(parseCost("win32", "None")).toBe(false);
        expect(parseCost("win32", undefined)).toBeNull();
    });

    it("reads NetworkManager's metered values, guesses included", () => {
        expect(parseCost("linux", "u 1")).toBe(true);
        expect(parseCost("linux", "u 3")).toBe(true);
        expect(parseCost("linux", "u 2")).toBe(false);
        expect(parseCost("linux", "u 4")).toBe(false);
        expect(parseCost("linux", "garbage")).toBeNull();
    });

    it("cannot say on macOS", () => {
        expect(parseCost("darwin", "anything")).toBeNull();
    });
});
