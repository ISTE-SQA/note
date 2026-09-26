import { draftConfig, readSending } from "../src/lib/draft.js";
import {
    dropOutgoing,
    isOutgoing,
    outgoingGone,
    outgoingIn,
    putOutgoing,
    stalled,
    type Outgoing
} from "../src/lib/outgoing.js";
import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";

/**
 * A message on its way (ADR 0025): what a draft says about its sending, and when a row that says
 * "Sending…" has stopped being believable.
 *
 * The browser probe sends a table into a real RocketChat and watches the row become the message; what
 * it cannot reach in reasonable time is the clock that turns an abandoned send into one somebody can
 * retry, which is why that is a pure function of `now`.
 */

function draft(config: Record<string, unknown>): Container {
    return { id: "d1", type: "rocketchat-draft", config } as unknown as Container;
}

const sentAt = "2026-09-16T12:00:00.000Z";
const later = (seconds: number): number => Date.parse(sentAt) + seconds * 1000;

function outgoing(sending: Outgoing["sending"]): Outgoing {
    return { draft: draft({}), body: "Numbers", threadId: "", sending };
}

describe("what a draft says about being sent", () => {
    it("says nothing for a draft nobody has sent", () => {
        expect(readSending(draft(draftConfig({ threadId: "" })))).toBeUndefined();
    });

    it("reads back what was written onto it", () => {
        const config = draftConfig(
            { threadId: "" },
            { at: sentAt, state: "failed", error: "Cannot reach the server", offline: true, messageIds: ["m1"] }
        );
        expect(readSending(draft(config))).toEqual({
            at: sentAt,
            state: "failed",
            error: "Cannot reach the server",
            offline: true,
            messageIds: ["m1"]
        });
    });

    it("treats a state it does not know as still sending, and ignores ids that are not ids", () => {
        const config = { draft: true, sending: { at: sentAt, state: "exploded", messageIds: ["m1", 7, null] } };
        expect(readSending(draft(config))).toEqual({ at: sentAt, state: "sending", messageIds: ["m1"] });
    });
});

describe("a send nobody is running any more", () => {
    it("is still believed for a minute", () => {
        expect(stalled(outgoing({ at: sentAt, state: "sending", messageIds: [] }), later(59))).toBe(false);
    });

    it("is offered for retrying after that", () => {
        expect(stalled(outgoing({ at: sentAt, state: "sending", messageIds: [] }), later(61))).toBe(true);
    });

    it("is never stalled once RocketChat has it, however long the tidying takes", () => {
        // Retrying one of these must not post it again; the service only finishes the adopting.
        expect(stalled(outgoing({ at: sentAt, state: "sending", messageIds: ["m1"] }), later(600))).toBe(false);
    });

    it("leaves a queued or failed row saying what it already says", () => {
        expect(stalled(outgoing({ at: sentAt, state: "queued", messageIds: [] }), later(600))).toBe(false);
        expect(stalled(outgoing({ at: sentAt, state: "failed", messageIds: [] }), later(600))).toBe(false);
    });
});

describe("a sent draft the service has deleted", () => {
    it("is not brought back by a listing that left before the deletion", () => {
        const room = "room-gone";
        const entry = { ...outgoing({ at: sentAt, state: "sending", messageIds: ["m1"] }), draft: draft({}) };
        putOutgoing(room, entry);
        // The deletion is heard, and the row is dropped once the message it became is drawn…
        outgoingGone(entry.draft.id);
        dropOutgoing(room, entry.draft.id);
        // …and then the composer's listing, taken a moment earlier, comes back with the draft in it.
        putOutgoing(room, entry);
        expect(isOutgoing(room, entry.draft.id)).toBe(false);
        expect(outgoingIn(room)).toEqual([]);
    });

    it("is still adopted when no deletion has been heard", () => {
        const room = "room-kept";
        const entry = {
            ...outgoing({ at: sentAt, state: "sending", messageIds: [] }),
            draft: { ...draft({}), id: "d2" }
        };
        putOutgoing(room, entry);
        expect(isOutgoing(room, "d2")).toBe(true);
    });
});
