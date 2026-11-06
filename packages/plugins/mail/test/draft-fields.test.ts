import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";
import { draftConfig, readDraft } from "../src/lib/draft";

/**
 * A mail the desktop app queued keeps its draft until it has gone (ADR 0042), marked `queuedAt`. The
 * composer writes a draft's config from its fields on every save, so a mark the fields did not carry
 * would be dropped by the next keystroke, and the draft would offer Send again for a mail on its way.
 */
function draft(config: Record<string, unknown>): Container {
    return { id: "d", type: "mail-draft", title: "Lunch", config } as unknown as Container;
}

describe("a draft whose mail is waiting to be sent", () => {
    it("keeps the mark through a save", () => {
        const fields = readDraft(draft({ mode: "new", to: ["a@example.org"], queuedAt: "2026-11-06T20:00:00.000Z" }));
        expect(fields.queuedAt).toBe("2026-11-06T20:00:00.000Z");
        expect(readDraft(draft(draftConfig(fields))).queuedAt).toBe("2026-11-06T20:00:00.000Z");
    });

    it("has no mark when nothing was queued", () => {
        const fields = readDraft(draft({ mode: "new" }));
        expect(fields.queuedAt).toBeNull();
        expect("queuedAt" in draftConfig(fields)).toBe(false);
    });
});
