import { shortTimeAgo } from "../src/components/time/messages";
import { formatTimeAgo } from "@vueuse/core";
import { describe, expect, it } from "vitest";

/**
 * The wording every timestamp in the shell uses.
 *
 * Through the library's formatter rather than by calling the message functions directly: what matters
 * is the sentence a person reads, and the library is what decides which unit that is. Fixed instants
 * either side of a fixed "now", so nothing here depends on when it runs.
 */

const now = new Date("2026-08-20T12:00:00Z");

function label(iso: string): string {
    return formatTimeAgo(new Date(iso), { messages: shortTimeAgo }, now);
}

describe("how long ago", () => {
    it("abbreviates the unit and drops the ago", () => {
        expect(label("2026-08-20T11:55:00Z")).toBe("5 min");
        expect(label("2026-08-20T09:00:00Z")).toBe("3 h");
        expect(label("2026-08-17T12:00:00Z")).toBe("3 d");
        expect(label("2026-07-20T12:00:00Z")).toBe("1 mo");
        expect(label("2024-08-20T12:00:00Z")).toBe("2 yr");
    });

    it("says nothing about seconds", () => {
        expect(label("2026-08-20T11:59:50Z")).toBe("now");
    });

    /** The tense has to survive losing "ago", and this is the whole of how. */
    it("keeps the future in front", () => {
        expect(label("2026-08-20T12:30:00Z")).toBe("in 30 min");
        expect(label("2026-08-23T12:00:00Z")).toBe("in 3 d");
    });
});
