import { editable, readEditPolicy, type MessageInfo } from "../src/lib/config.js";
import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";

/**
 * Whether ↑ in an empty box has anything to offer.
 *
 * The browser probe (`scratchpad/correct.mjs`) proves the gesture end to end against a real
 * RocketChat, including a server that refuses editing outright. What it cannot do in a reasonable
 * time is the **clock**: a window of a few minutes takes a few minutes to close. That arithmetic is
 * this file, and it is the whole reason the decision is a pure function of `now`.
 */

const server = (editing: unknown): Container => ({ config: { editing } }) as unknown as Container;

function message(over: Partial<MessageInfo> = {}): MessageInfo {
    return {
        messageId: "m1",
        at: new Date("2026-08-17T12:00:00Z").toISOString(),
        authorId: "u1",
        authorName: "Me",
        username: "me",
        hasFile: false,
        hasText: true,
        threadId: "",
        replyCount: 0,
        reactions: [],
        editedAt: "",
        ...over
    };
}

const noon = Date.parse("2026-08-17T12:00:00Z");
const minutes = (count: number): number => noon + count * 60_000;

describe("the server's editing policy", () => {
    it("is permissive when the server has not said", () => {
        expect(readEditPolicy(undefined)).toEqual({ allowed: true, minutes: 0 });
        expect(readEditPolicy(server(undefined))).toEqual({ allowed: true, minutes: 0 });
    });

    it("is read as the mirror wrote it", () => {
        expect(readEditPolicy(server({ allowed: false, minutes: 5 }))).toEqual({ allowed: false, minutes: 5 });
    });

    it("treats zero and nonsense alike as no limit, which is RocketChat's own convention", () => {
        expect(readEditPolicy(server({ allowed: true, minutes: 0 })).minutes).toBe(0);
        expect(readEditPolicy(server({ allowed: true, minutes: "soon" })).minutes).toBe(0);
    });
});

describe("what ↑ may offer", () => {
    const open = { allowed: true, minutes: 0 };
    const window = { allowed: true, minutes: 5 };

    it("offers my own last message", () => {
        expect(editable(message(), open, "me", minutes(60))).toBe(true);
    });

    it("never offers somebody else's", () => {
        expect(editable(message({ username: "anna" }), open, "me", noon)).toBe(false);
    });

    it("knows my message by my user id when the handle it carries is no longer what I am called", () => {
        // Renamed: the message says "me.old", and the mirrored handle may say either name.
        expect(editable(message({ username: "me.old" }), open, "me", noon, "u1")).toBe(true);
        expect(editable(message({ username: "me" }), open, "me", noon, "u2")).toBe(false);
    });

    it("offers nothing at all when the server has editing turned off", () => {
        expect(editable(message(), { allowed: false, minutes: 0 }, "me", noon)).toBe(false);
    });

    it("offers nothing when we do not know who we are", () => {
        // A server container with no username on it: every message would otherwise look like nobody's,
        // and `"" === ""` would make every *anonymous* message mine.
        expect(editable(message({ username: "" }), open, "", noon)).toBe(false);
    });

    it("stops offering once the window has closed", () => {
        expect(editable(message(), window, "me", minutes(4))).toBe(true);
        expect(editable(message(), window, "me", minutes(5))).toBe(false);
        expect(editable(message(), window, "me", minutes(90))).toBe(false);
    });

    it("does not offer a message that is a file", () => {
        // Its text is the caption RocketChat keeps beside the upload, and rewriting that through
        // `chat.update` is not what the gesture means.
        expect(editable(message({ hasFile: true }), open, "me", noon)).toBe(false);
    });

    it("does not offer one whose timestamp it cannot read", () => {
        expect(editable(message({ at: "" }), window, "me", noon)).toBe(false);
    });
});
