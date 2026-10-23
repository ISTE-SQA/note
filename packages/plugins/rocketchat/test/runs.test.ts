import { describe, expect, it } from "vitest";
import { continues, type MessageInfo } from "../src/lib/config.js";

/**
 * Which rows of a transcript are drawn as one run under a single name. The case this exists for is the
 * row sent from here that has not arrived yet: it knows the handle it was sent as but not the id.
 */

function info(overrides: Partial<MessageInfo>): MessageInfo {
    return {
        messageId: "m",
        at: "2026-09-21T10:00:00.000Z",
        authorId: "u1",
        authorName: "Anna",
        username: "anna",
        hasFile: false,
        hasText: true,
        threadId: "",
        replyCount: 0,
        reactions: [],
        editedAt: "",
        viaSearch: false,
        blocks: [],
        pictures: [],
        lead: "",
        ...overrides
    };
}

describe("continues", () => {
    it("continues a message that has arrived with one still on its way", () => {
        const arrived = info({});
        const pending = info({ messageId: "", authorId: "", at: "2026-09-21T10:00:01.000Z" });
        expect(continues(arrived, pending)).toBe(true);
    });

    it("continues across a clock a second behind the server's", () => {
        const arrived = info({});
        const pending = info({ messageId: "", authorId: "", at: "2026-09-21T09:59:59.000Z" });
        expect(continues(arrived, pending)).toBe(true);
    });

    it("does not join two people who share neither id nor handle", () => {
        expect(continues(info({}), info({ authorId: "", username: "ben" }))).toBe(false);
        expect(continues(info({ username: "", authorId: "" }), info({ authorId: "", username: "" }))).toBe(false);
    });

    it("goes by the id when both rows have one", () => {
        expect(continues(info({}), info({ authorId: "u2" }))).toBe(false);
    });

    it("breaks a run after five minutes", () => {
        expect(continues(info({}), info({ at: "2026-09-21T10:05:00.000Z" }))).toBe(false);
        expect(continues(info({}), info({ at: "2026-09-21T10:04:59.000Z" }))).toBe(true);
    });
});
