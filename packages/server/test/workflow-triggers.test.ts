import { payloadMatches } from "../src/workflows/triggers.js";
import { describe, expect, it } from "vitest";

/**
 * Matching a delivery against a subscription's configuration. Strings are phrases to look for; an
 * `enum` is a choice, matched exactly and defaulted (ADR 0153) — the case `calendar.eventUpcoming`,
 * which fires once per lead time, depends on.
 */

const schema = {
    type: "object",
    properties: {
        before: { type: "string", enum: ["0m", "1h", "12h", "1d"], default: "1d" },
        subject: { type: "string" }
    }
};

describe("payloadMatches", () => {
    it("matches a free-text filter by substring, case-insensitively", () => {
        expect(payloadMatches({ subject: "invoice" }, { subject: "Your INVOICE for August" })).toBe(true);
        expect(payloadMatches({ subject: "invoice" }, { subject: "Receipt" })).toBe(false);
    });

    it("matches an enum exactly, not as a substring", () => {
        expect(payloadMatches({ before: "1h" }, { before: "1h" }, schema)).toBe(true);
        expect(payloadMatches({ before: "1h" }, { before: "12h" }, schema)).toBe(false);
    });

    it("uses the enum's default for a node that was never given a value", () => {
        expect(payloadMatches({}, { before: "1d" }, schema)).toBe(true);
        expect(payloadMatches({}, { before: "1h" }, schema)).toBe(false);
    });

    it("still matches everything when no schema is known", () => {
        expect(payloadMatches({}, { before: "1h" })).toBe(true);
    });
});
