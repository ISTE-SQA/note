import { describe, expect, it } from "vitest";
import { fromEjson } from "../service/ddp.js";
import { messageFromFrame } from "../service/rocketchat/wire.js";

/**
 * A message off the realtime socket is the same document a REST read returns (ADR 0069), and is read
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

/**
 * A forward, as RocketChat 8.8 stored the one its own Forward button posts (`chat.postMessage` with
 * the original's permalink as the text), captured on 2026-10-13: a bare link, and the quote the server
 * hung off it — with the original's picture nested inside.
 */
describe("a forwarded message", () => {
    const forwarded = {
        _id: "XshuWzamPaTgSeBdi",
        alias: "",
        msg: "[ ](http://localhost:3000/channel/random?msg=BEPZ9XvAtbPeucD49)",
        attachments: [
            {
                text: "",
                message_link: "http://localhost:3000/channel/random?msg=BEPZ9XvAtbPeucD49",
                author_name: "admin",
                author_icon: "/avatar/admin",
                attachments: [
                    {
                        title: "new-shell.png",
                        title_link: "/file-upload/6ab3bc549fb23b2412c9c3fa/new-shell.png",
                        title_link_download: true,
                        image_dimensions: { width: 480, height: 293 },
                        image_url: "/file-upload/6ab3bc549fb23b2412c9c3fb/new-shell.png",
                        image_type: "image/png",
                        image_size: 4703,
                        type: "file",
                        fileId: "6ab3bc549fb23b2412c9c3fa"
                    }
                ],
                ts: "2026-09-23T11:47:32.430Z"
            }
        ],
        ts: "2026-10-13T13:43:23.292Z",
        u: { _id: "6ab3babc9fb23b2412c9c39a", username: "admin", name: "Administrator" },
        rid: "6ab3bc519fb23b2412c9c3b1",
        _updatedAt: "2026-10-13T13:43:23.316Z",
        urls: [{ url: "http://localhost:3000/channel/random?msg=BEPZ9XvAtbPeucD49", meta: {}, ignoreParse: true }]
    };

    it("carries the quoted message, its author and its file", () => {
        expect(messageFromFrame(forwarded)?.quotes).toEqual([
            {
                messageId: "BEPZ9XvAtbPeucD49",
                author: "admin",
                text: "",
                at: "2026-09-23T11:47:32.430Z",
                files: [{ id: "6ab3bc549fb23b2412c9c3fa", name: "new-shell.png", contentType: "image/png" }]
            }
        ]);
    });

    it("has no quotes when nothing was quoted", () => {
        expect(messageFromFrame(rest)).not.toHaveProperty("quotes");
    });
});
