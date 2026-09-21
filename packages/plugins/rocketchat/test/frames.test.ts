import { describe, expect, it } from "vitest";
import { fromEjson } from "../service/ddp.js";
import { messageFromFrame } from "../service/rocketchat.js";

/**
 * A message off the realtime socket is the same document a REST read returns (ADR 0207), and is read
 * by the same code. These two are one message as RocketChat 8.8.1 sent it on 2026-09-21 — edited,
 * reacted to and replied to — once as `stream-room-messages` carried it and once as
 * `chat.syncMessages` answered for it a moment later.
 */

const frame = {
    _id: "3ku3kuGiqz9Eu9TJJ",
    alias: "",
    msg: "capture probe edited",
    attachments: [],
    parseUrls: true,
    groupable: false,
    ts: { $date: 1789974557541 },
    u: { _id: "6aaaa67c1c1e568436cf3c5a", username: "admin", name: "Administrator" },
    rid: "GENERAL",
    _updatedAt: { $date: 1789974559267 },
    md: [{ type: "PARAGRAPH", value: [{ type: "PLAIN_TEXT", value: "capture probe edited" }] }],
    mentions: [],
    channels: [],
    urls: [],
    replies: ["6aaaa67c1c1e568436cf3c5a"],
    tcount: 1,
    tlm: { $date: 1789974558137 },
    editedAt: { $date: 1789974558733 },
    editedBy: { _id: "6aaaa67c1c1e568436cf3c5a", username: "admin" },
    reactions: { ":+1:": { usernames: ["admin"] } }
};

const rest = {
    ...frame,
    ts: "2026-09-21T07:09:17.541Z",
    _updatedAt: "2026-09-21T07:09:19.267Z",
    tlm: "2026-09-21T07:09:18.137Z",
    editedAt: "2026-09-21T07:09:18.733Z"
};

describe("a message off the socket", () => {
    it("is the REST document once its dates are decoded", () => {
        expect(fromEjson(frame)).toEqual(rest);
    });

    it("reads exactly as the same message read over REST", () => {
        const fromSocket = messageFromFrame(fromEjson(frame));
        expect(fromSocket).toEqual(messageFromFrame(rest));
        expect(fromSocket).toMatchObject({
            id: "3ku3kuGiqz9Eu9TJJ",
            at: "2026-09-21T07:09:17.541Z",
            updatedAt: "2026-09-21T07:09:19.267Z",
            editedAt: "2026-09-21T07:09:18.733Z",
            markdown: "capture probe edited",
            username: "admin",
            authorName: "Administrator",
            replyCount: 1,
            reactions: [{ emoji: ":+1:", usernames: ["admin"] }],
            system: false
        });
    });

    it("decodes dates wherever they are, and leaves everything else alone", () => {
        expect(fromEjson({ a: [{ $date: 0 }], b: { $date: "no" }, c: null, d: 2 })).toEqual({
            a: ["1970-01-01T00:00:00.000Z"],
            b: { $date: "no" },
            c: null,
            d: 2
        });
    });

    it("is not a message without an id or a time it was said", () => {
        expect(messageFromFrame({ rid: "GENERAL", msg: "hi" })).toBeUndefined();
        expect(messageFromFrame({ _id: "x", ts: "not a date" })).toBeUndefined();
        expect(messageFromFrame(null)).toBeUndefined();
    });
});
