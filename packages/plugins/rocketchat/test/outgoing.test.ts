import { draftConfig, readSending } from "../src/lib/draft.js";
import {
    deliver,
    dropOutgoing,
    finished,
    finishHandOver,
    handOverStalled,
    isOutgoing,
    outgoingGone,
    outgoingIn,
    putOutgoing,
    stalled,
    type Outgoing
} from "../src/lib/outgoing.js";
import type { Container } from "@note/protocol";
import type { ContainerContext } from "@note/plugin-api";
import { describe, expect, it } from "vitest";
import { ref } from "vue";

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

/**
 * A draft that has already become its message, coming back (2026-10-08).
 *
 * A pending row is drawn under the whole transcript and hides the message it names, so a draft that
 * returns after the hand-over takes its message out of its place and draws it as the newest thing in
 * the room. A draft written offline had two nodes in the tree document and was restored and deleted
 * again at every settle; whatever does it next, a draft that says what it became, or whose message is
 * already here with what was written, is that message and not one on its way.
 */
describe("a draft that has already become its message", () => {
    it("reads back the message it became", () => {
        const config = draftConfig(
            { threadId: "" },
            { at: sentAt, state: "sending", messageIds: ["m1"], adoptedAs: "message-container" }
        );
        expect(readSending(draft(config))?.adoptedAs).toBe("message-container");
    });

    it("is finished once it says what it became", () => {
        const entry = outgoing({ at: sentAt, state: "sending", messageIds: ["m1"], adoptedAs: "c1" });
        expect(finished(entry, new Set())).toBe(true);
    });

    it("is finished once its message is here with what was written, though the draft never said so", () => {
        const entry = outgoing({ at: sentAt, state: "sending", messageIds: ["m1"] });
        expect(finished(entry, new Set(["m1"]))).toBe(true);
        expect(finished(entry, new Set(["m2"]))).toBe(false);
    });

    it("is not finished while RocketChat has not named a message", () => {
        expect(finished(outgoing({ at: sentAt, state: "queued", messageIds: [] }), new Set(["m1"]))).toBe(false);
    });

    it("is never adopted from a listing", () => {
        const room = "room-adopted";
        const entry = {
            ...outgoing({ at: sentAt, state: "sending", messageIds: ["m1"], adoptedAs: "c1" }),
            draft: { ...draft({}), id: "d3" }
        };
        putOutgoing(room, entry);
        expect(isOutgoing(room, "d3")).toBe(false);
    });
});

/**
 * A send made with no server, as the desktop app's outbox replays it: every write to the draft and the
 * send itself, in the order they were made. A write about the send that lands *after* it replaces what
 * the service wrote when it made it — the upstream ids — and the row goes back to waiting on a message
 * RocketChat already has.
 */
describe("a send made with no server", () => {
    function fake(reach: "online" | "offline") {
        const order: string[] = [];
        let config: Record<string, unknown> = draftConfig({ threadId: "" });
        const ctx = {
            core: { reachability: ref(reach) },
            log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
            containers: {
                get: async () => draft(config),
                update: async (_id: string, patch: { config: Record<string, unknown> }) => {
                    config = patch.config;
                    order.push(`write ${(patch.config.sending as { state: string }).state}`);
                    return draft(config);
                }
            },
            rpc: async () => {
                order.push("send");
                return { queued: true };
            }
        } as unknown as ContainerContext;
        return { ctx, order };
    }

    const target = { roomId: "room-queued", threadId: "", policy: { allow: [], deny: [] } };

    it("writes that it is queued ahead of the send, and nothing after it", async () => {
        const { ctx, order } = fake("offline");
        const entry = {
            ...outgoing({ at: sentAt, state: "sending", messageIds: [] }),
            draft: { ...draft({}), id: "d3" }
        };
        putOutgoing(target.roomId, entry);
        await deliver(ctx, target, entry);
        expect(order).toEqual(["write queued", "send"]);
        expect(outgoingIn(target.roomId).find((sent) => sent.draft.id === "d3")?.sending.state).toBe("queued");
    });

    it("says queued in this window only when the send was queued without being expected to be", async () => {
        const { ctx, order } = fake("online");
        const entry = {
            ...outgoing({ at: sentAt, state: "sending", messageIds: [] }),
            draft: { ...draft({}), id: "d4" }
        };
        putOutgoing(target.roomId, entry);
        await deliver(ctx, target, entry);
        expect(order).toEqual(["write sending", "send"]);
        expect(outgoingIn(target.roomId).find((sent) => sent.draft.id === "d4")?.sending.state).toBe("queued");
    });
});

describe("a sent draft the service stopped handing over", () => {
    // The 2026-10-13 case: Send at 10:55:52, ids written at 10:56:15, the service's retries over by
    // about 10:58:10, and the message filed at 10:58:21 — the draft then sat at the bottom of the room.
    function stuck(id: string, updatedAt = sentAt): Outgoing {
        return {
            ...outgoing({ at: sentAt, state: "sending", messageIds: ["m1"], sent: "Numbers" }),
            draft: { ...draft({}), id, updatedAt }
        };
    }

    it("is left to the service while it may still be handing it over", () => {
        expect(handOverStalled(stuck("h1"), new Set(["m1"]), later(19))).toBe(false);
        expect(handOverStalled(stuck("h1"), new Set(["m1"]), later(20))).toBe(true);
    });

    it("is only stalled once the room has the message it became", () => {
        expect(handOverStalled(stuck("h2"), new Set(), later(600))).toBe(false);
        expect(handOverStalled(stuck("h2"), new Set(["m2"]), later(600))).toBe(false);
    });

    it("is never stalled once handed over, or before RocketChat named a message", () => {
        const handed = { ...stuck("h3"), sending: { ...stuck("h3").sending, adoptedAs: "c1" } };
        expect(handOverStalled(handed, new Set(["m1"]), later(600))).toBe(false);
        const unnamed = { ...stuck("h3"), sending: { at: sentAt, state: "sending" as const, messageIds: [] } };
        expect(handOverStalled(unnamed, new Set(["m1"]), later(600))).toBe(false);
    });

    it("asks the service to finish it, without posting, and not again straight away", async () => {
        const asked: unknown[] = [];
        const ctx = {
            rpc: async (request: unknown) => {
                asked.push(request);
                return { sent: true, already: true };
            },
            log: { debug: () => undefined }
        } as unknown as ContainerContext;
        const entry = stuck("h4");
        await finishHandOver(ctx, "room-stuck", entry);
        expect(asked).toEqual([
            { containerId: "room-stuck", action: "send", payload: { draftId: "h4", written: "Numbers" } }
        ]);
        // Asked just now: not stalled again until a minute has gone, whatever the clock in the test says.
        expect(handOverStalled(entry, new Set(["m1"]), Date.now() + 30_000)).toBe(false);
        expect(handOverStalled(entry, new Set(["m1"]), Date.now() + 61_000)).toBe(true);
    });

    it("keeps what RocketChat was sent when the draft is read back", () => {
        const config = draftConfig({ threadId: "" }, { at: sentAt, state: "sending", messageIds: ["m1"], sent: "x" });
        expect(readSending(draft(config))?.sent).toBe("x");
    });
});
