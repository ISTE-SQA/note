import { readMessage } from "../src/lib/config.js";
import { roomName } from "../src/lib/rooms.js";
import { discussionsOf, matchesDiscussion, matchesThread, oneLine, threadsIn } from "../src/lib/threads.js";
import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";

/**
 * The side panel's arithmetic: which messages are threads, which rooms hang off this one, and what
 * survives the search box.
 *
 * Worth testing away from the view for the reason `rooms.ts` is: a discussion filed under the wrong
 * room looks exactly like a discussion, and a thread sorted by when it was *started* rather than by
 * when it was last answered looks exactly like a list.
 */

function message(
    id: string,
    config: Record<string, unknown>
): { container: Container; info: ReturnType<typeof readMessage> } {
    const container = { id, type: "rocketchat-message", title: "", config } as unknown as Container;
    return { container, info: readMessage(container) };
}

function room(id: string, title: string, config: Record<string, unknown>): Container {
    return { id, type: "rocketchat-channel", title, config } as unknown as Container;
}

const NO_BODIES = new Map<string, string>();

describe("the threads in a room", () => {
    it("is the messages that have replies, and nothing else", () => {
        const rows = threadsIn(
            [
                message("a", { messageId: "m1", at: "2026-01-01T09:00:00Z", replyCount: 2, authorName: "Anna" }),
                message("b", { messageId: "m2", at: "2026-01-01T09:05:00Z", replyCount: 0 }),
                message("c", { messageId: "m3", at: "2026-01-01T09:06:00Z", threadId: "m1" })
            ],
            NO_BODIES
        );
        expect(rows.map((row) => row.container.id)).toEqual(["a"]);
        expect(rows[0]!.replyCount).toBe(2);
        expect(rows[0]!.by).toBe("Anna");
    });

    it("sorts by the last reply, not by when the thread was started", () => {
        const rows = threadsIn(
            [
                message("old", { messageId: "m1", at: "2026-01-01T09:00:00Z", replyCount: 1 }),
                message("new", { messageId: "m2", at: "2026-03-01T09:00:00Z", replyCount: 1 }),
                // The March thread has not been answered since; the January one was answered today.
                message("r1", { messageId: "r1", at: "2026-06-01T09:00:00Z", threadId: "m1" }),
                message("r2", { messageId: "r2", at: "2026-03-01T09:30:00Z", threadId: "m2" })
            ],
            NO_BODIES
        );
        expect(rows.map((row) => row.container.id)).toEqual(["old", "new"]);
    });

    it("falls back to the message's own time when no reply has been mirrored", () => {
        const rows = threadsIn(
            [message("a", { messageId: "m1", at: "2026-01-01T09:00:00Z", replyCount: 4 })],
            NO_BODIES
        );
        expect(rows[0]!.lastAt).toBe("2026-01-01T09:00:00Z");
    });

    it("previews the body when it has been read, and the title when it has not", () => {
        const entries = [message("a", { messageId: "m1", at: "2026-01-01T09:00:00Z", replyCount: 1 })];
        entries[0]!.container.title = "the deploy is stuck";
        expect(threadsIn(entries, NO_BODIES)[0]!.preview).toBe("the deploy is stuck");
        expect(threadsIn(entries, new Map([["a", "**it is unstuck now**"]]))[0]!.preview).toBe("it is unstuck now");
    });
});

describe("a one-line preview", () => {
    it("takes the first line that has anything on it", () => {
        expect(oneLine("\n\n  \nhello there\nand more")).toBe("hello there");
    });

    it("looks past a quote, which is a link with no label", () => {
        expect(oneLine("[ ](http://chat.example/?msg=abc)\nmy answer")).toBe("my answer");
    });

    it("is empty for a message that is only an embed", () => {
        expect(oneLine("!embed[019ffb5d-5266-79fb-9868-0700730a6192]")).toBe("");
    });
});

describe("the discussions hanging off a room", () => {
    const rooms = [
        room("d1", "Zebra colours", { channelId: "r-d1", parentRoomId: "r-general", kind: "c" }),
        room("d2", "Apple crates", { channelId: "r-d2", parentRoomId: "r-general", kind: "c" }),
        room("d3", "Somewhere else", { channelId: "r-d3", parentRoomId: "r-random", kind: "c" }),
        room("c1", "general", { channelId: "r-general", kind: "c" })
    ];

    it("matches on the upstream id RocketChat calls prid", () => {
        expect(discussionsOf(rooms, "r-general").map((row) => row.container.id)).toEqual(["d2", "d1"]);
    });

    it("answers nothing for a room whose upstream id is not known", () => {
        expect(discussionsOf(rooms, "")).toEqual([]);
    });
});

describe("the panel's search box", () => {
    const [thread] = threadsIn(
        [
            message("a", {
                messageId: "m1",
                at: "2026-01-01T09:00:00Z",
                replyCount: 1,
                authorName: "Anna Meier",
                username: "anna"
            })
        ],
        new Map([["a", "the deployment is stuck again"]])
    );

    it("matches the text, the display name and the handle", () => {
        expect(matchesThread(thread!, "deployment")).toBe(true);
        expect(matchesThread(thread!, "meier")).toBe(true);
        expect(matchesThread(thread!, "anna")).toBe(true);
        expect(matchesThread(thread!, "kubernetes")).toBe(false);
    });

    it("matches a discussion by its name and its topic", () => {
        const rows = discussionsOf([room("d1", "Release planning", { parentRoomId: "r1", topic: "for June" })], "r1");
        expect(matchesDiscussion(rows[0]!, "release")).toBe(true);
        expect(matchesDiscussion(rows[0]!, "june")).toBe(true);
        expect(matchesDiscussion(rows[0]!, "hiring")).toBe(false);
    });

    it("keeps everything when nothing has been typed", () => {
        expect(matchesThread(thread!, "")).toBe(true);
    });
});

describe("a channel's name", () => {
    it("turns spaces into hyphens, which is what everybody means by them", () => {
        expect(roomName("release planning")).toBe("release-planning");
    });

    it("drops what RocketChat will not take", () => {
        expect(roomName("q3 / planning!")).toBe("q3-planning");
    });

    it("leaves an already-valid name alone", () => {
        expect(roomName("release-planning.2026")).toBe("release-planning.2026");
    });

    it("is empty for a name that is nothing but punctuation", () => {
        expect(roomName("!!!")).toBe("");
    });
});
