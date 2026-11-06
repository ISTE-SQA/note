import { draftConfig, readSending } from "../src/lib/draft.js";
import {
    deliver,
    discard,
    dropOutgoing,
    finished,
    isOutgoing,
    outgoingGone,
    outgoingIn,
    putOutgoing,
    type Outgoing
} from "../src/lib/outgoing.js";
import type { Container } from "@note/protocol";
import type { ContainerContext } from "@note/plugin-api";
import { describe, expect, it } from "vitest";
import { ref } from "vue";

/**
 * A message on its way (ADR 0025): what a draft says about its sending, and the window's half of it —
 * prepare, hand over, and never stand between the service and the draft (`service/courier.ts`).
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
 * The window prepares and hands over; from the answer on, the draft is the service's to write.
 */
describe("a send this window hands over", () => {
    function fake(options: { answer?: unknown; refuse?: Error; held?: Record<string, unknown> } = {}) {
        const order: string[] = [];
        let config: Record<string, unknown> = { ...draftConfig({ threadId: "" }), ...(options.held ?? {}) };
        const ctx = {
            core: { reachability: ref("online") },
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
                if (options.refuse) {
                    throw options.refuse;
                }
                return options.answer ?? { accepted: true };
            }
        } as unknown as ContainerContext;
        return { ctx, order };
    }

    const target = { roomId: "room-handover", threadId: "", policy: { allow: [], deny: [] } };
    function entryFor(id: string): Outgoing {
        return { ...outgoing({ at: sentAt, state: "sending", messageIds: [] }), draft: { ...draft({}), id } };
    }

    it("asks the service and writes nothing about it itself", async () => {
        const { ctx, order } = fake();
        const entry = entryFor("d3");
        putOutgoing(target.roomId, entry);
        await deliver(ctx, target, entry);
        expect(order).toEqual(["send"]);
        expect(outgoingIn(target.roomId).find((sent) => sent.draft.id === "d3")?.sending.state).toBe("sending");
    });

    it("says queued in this window when the desktop app is holding the request", async () => {
        const { ctx, order } = fake({ answer: { queued: true } });
        const entry = entryFor("d4");
        putOutgoing(target.roomId, entry);
        await deliver(ctx, target, entry);
        expect(order).toEqual(["send"]);
        expect(outgoingIn(target.roomId).find((sent) => sent.draft.id === "d4")?.sending.state).toBe("queued");
    });

    it("writes that it failed when the request could not be made at all", async () => {
        const { ctx, order } = fake({ refuse: new Error("This needs the server, and this machine cannot reach it.") });
        const entry = entryFor("d5");
        putOutgoing(target.roomId, entry);
        await deliver(ctx, target, entry);
        expect(order).toEqual(["send", "write failed"]);
    });

    /**
     * The answer can be lost after the service took the request. The draft then carries the request
     * and its seal, and a "failed" written over it would take the request away from the courier.
     */
    it("does not write over a request the service has already taken", async () => {
        const { ctx, order } = fake({
            refuse: new TypeError("Failed to fetch"),
            held: { sending: { at: sentAt, state: "sending", request: { markdown: "x" }, seal: "ab" } }
        });
        const entry = entryFor("d6");
        putOutgoing(target.roomId, entry);
        await deliver(ctx, target, entry);
        expect(order).toEqual(["send"]);
    });
});

describe("a message that did not go, thrown away", () => {
    it("deletes the draft and takes the row, even when the draft was already gone", async () => {
        const removed: string[] = [];
        const ctx = {
            log: { debug: () => {} },
            containers: {
                remove: async (id: string) => {
                    removed.push(id);
                    throw new Error("404");
                }
            }
        } as unknown as ContainerContext;
        const room = "room-discard";
        const entry = {
            ...outgoing({ at: sentAt, state: "failed", messageIds: [] }),
            draft: { ...draft({}), id: "x1" }
        };
        putOutgoing(room, entry);
        await discard(ctx, room, entry);
        expect(removed).toEqual(["x1"]);
        expect(isOutgoing(room, "x1")).toBe(false);
        // And no listing brings it back.
        putOutgoing(room, entry);
        expect(isOutgoing(room, "x1")).toBe(false);
    });
});

describe("what RocketChat was sent", () => {
    it("is kept when the draft is read back", () => {
        const config = draftConfig({ threadId: "" }, { at: sentAt, state: "sending", messageIds: ["m1"], sent: "x" });
        expect(readSending(draft(config))?.sent).toBe("x");
    });

    it("comes with when the service tries again", () => {
        const config = draftConfig(
            { threadId: "" },
            {
                at: sentAt,
                state: "sending",
                error: "RocketChat answered 503",
                retryAt: new Date(later(30)).toISOString(),
                messageIds: []
            }
        );
        expect(readSending(draft(config))?.retryAt).toBe(new Date(later(30)).toISOString());
    });
});
