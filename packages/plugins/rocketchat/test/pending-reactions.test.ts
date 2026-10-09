import { afterEach, describe, expect, it, vi } from "vitest";
import { UNMIRRORED_MS, intendReaction, overlay, reactionAnswered, withPending } from "../src/lib/pending-reactions.js";

/**
 * A reaction drawn when it is chosen, not when the mirror reads it back (2026-10-08): with a poor
 * connection that was the length of the request, and with none the length of the outbox's wait.
 */
describe("a reaction laid over the mirror's", () => {
    const thumbs = ":thumbsup:";

    it("adds this account to a reaction others have left, at the end", () => {
        const { drawn, agreed } = overlay(
            [{ emoji: thumbs, usernames: ["ana"] }],
            new Map([[thumbs, { on: true }]]),
            "me"
        );
        expect(drawn).toEqual([{ emoji: thumbs, usernames: ["ana", "me"] }]);
        expect(agreed).toEqual([]);
    });

    it("makes a chip for an emoji nobody had used", () => {
        const { drawn } = overlay([{ emoji: thumbs, usernames: ["ana"] }], new Map([[":tada:", { on: true }]]), "me");
        expect(drawn.map((reaction) => reaction.emoji)).toEqual([thumbs, ":tada:"]);
    });

    it("takes this account away, and the chip when nobody is left", () => {
        const mirrored = [
            { emoji: thumbs, usernames: ["me"] },
            { emoji: ":tada:", usernames: ["ana", "me"] }
        ];
        const held = new Map([
            [thumbs, { on: false }],
            [":tada:", { on: false }]
        ]);
        expect(overlay(mirrored, held, "me").drawn).toEqual([{ emoji: ":tada:", usernames: ["ana"] }]);
    });

    it("lets go of what the mirror already says, and draws the mirror", () => {
        const mirrored = [{ emoji: thumbs, usernames: ["ana", "me"] }];
        const { drawn, agreed } = overlay(mirrored, new Map([[thumbs, { on: true }]]), "me");
        expect(drawn).toEqual(mirrored);
        expect(agreed).toEqual([thumbs]);
    });

    it("lets go once the mirror's people for the emoji move, whatever name this account has there", () => {
        // Renamed: the mirror lists the account as "me", but a stale `self` still says "me.old".
        const before = JSON.stringify(["ana"]);
        const mirrored = [{ emoji: thumbs, usernames: ["ana", "me"] }];
        const { drawn, agreed } = overlay(mirrored, new Map([[thumbs, { on: true, was: before }]]), "me.old");
        expect(drawn).toEqual(mirrored);
        expect(agreed).toEqual([thumbs]);
    });

    it("holds on while the mirror's people for the emoji are what they were", () => {
        const was = JSON.stringify(["ana"]);
        const { drawn, agreed } = overlay(
            [{ emoji: thumbs, usernames: ["ana"] }],
            new Map([[thumbs, { on: true, was }]]),
            "me"
        );
        expect(drawn).toEqual([{ emoji: thumbs, usernames: ["ana", "me"] }]);
        expect(agreed).toEqual([]);
    });

    it("never changes what it was given", () => {
        const mirrored = [{ emoji: thumbs, usernames: ["ana"] }];
        overlay(mirrored, new Map([[thumbs, { on: true }]]), "me");
        expect(mirrored).toEqual([{ emoji: thumbs, usernames: ["ana"] }]);
    });
});

describe("how long a reaction is drawn ahead of the mirror", () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it("is drawn from the moment it is chosen", () => {
        intendReaction("m-chosen", ":tada:", true);
        expect(withPending("m-chosen", [], "me")).toEqual([{ emoji: ":tada:", usernames: ["me"] }]);
    });

    it("goes at once when the call fails", () => {
        intendReaction("m-failed", ":tada:", true);
        reactionAnswered("m-failed", ":tada:", "failed");
        expect(withPending("m-failed", [], "me")).toEqual([]);
    });

    it("stays while the outbox holds the call", () => {
        vi.useFakeTimers();
        intendReaction("m-queued", ":tada:", true);
        reactionAnswered("m-queued", ":tada:", "queued");
        vi.advanceTimersByTime(UNMIRRORED_MS * 10);
        expect(withPending("m-queued", [], "me")).toEqual([{ emoji: ":tada:", usernames: ["me"] }]);
    });

    it("gives a delivered call a while to be mirrored, and no longer", () => {
        vi.useFakeTimers();
        intendReaction("m-delivered", ":tada:", true);
        reactionAnswered("m-delivered", ":tada:", "delivered");
        vi.advanceTimersByTime(UNMIRRORED_MS - 1);
        expect(withPending("m-delivered", [], "me")).toHaveLength(1);
        vi.advanceTimersByTime(1);
        expect(withPending("m-delivered", [], "me")).toEqual([]);
    });

    it("is let go of once the mirror agrees, and the mirror's word is drawn after that", async () => {
        intendReaction("m-agreed", ":tada:", true);
        withPending("m-agreed", [{ emoji: ":tada:", usernames: ["me"] }], "me");
        await Promise.resolve();
        // Somebody's other client took it back: that is what is drawn now.
        expect(withPending("m-agreed", [], "me")).toEqual([]);
    });
});
