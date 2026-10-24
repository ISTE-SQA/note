import { RocketChatSource } from "../service/rocketchat.js";
import { readSettings } from "../service/source.js";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * A room too far behind for one `chat.syncMessages` answer (2026-10-24).
 *
 * The `lastUpdate` form has no count, and one answer of hundreds of megabytes killed the service on
 * cluster6 while V8 turned it into a string. These hold that an answer over the cap is never decoded,
 * that the room is then walked with RocketChat's cursor form until it has caught up, and that the walk
 * neither skips the messages sharing a page's last millisecond nor the deletions in between.
 */

afterEach(() => {
    vi.unstubAllGlobals();
});

const room = { id: "GENERAL", name: "general", kind: "c", parentRoomId: undefined, topic: "", unread: 0 };

interface Held {
    _id: string;
    updated: number;
}

/** RocketChat 8.8's `chat.syncMessages`, both forms, over a room's messages and its trash. */
function chatServer(messages: Held[], deleted: Held[], padding: number) {
    const asked: URLSearchParams[] = [];
    const raw = (message: Held) => ({
        _id: message._id,
        rid: room.id,
        ts: new Date(message.updated).toISOString(),
        _updatedAt: new Date(message.updated).toISOString(),
        msg: `${message._id} ${"x".repeat(padding)}`,
        u: { _id: "u2", username: "bob" }
    });
    const gone = (entry: Held) => ({ _id: entry._id, _deletedAt: new Date(entry.updated).toISOString() });
    const fetcher = (async (input: string | URL) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/api/v1/login")) {
            return new Response(JSON.stringify({ data: { userId: "u1", authToken: "session" } }), { status: 200 });
        }
        const query = url.searchParams;
        asked.push(query);
        let result: unknown;
        if (query.get("lastUpdate")) {
            const since = Date.parse(query.get("lastUpdate")!);
            result = {
                updated: messages.filter((message) => message.updated > since).map(raw),
                deleted: deleted.filter((entry) => entry.updated > since).map(gone)
            };
        } else {
            const next = Number(query.get("next"));
            const count = Number(query.get("count"));
            const from = query.get("type") === "UPDATED" ? messages : deleted;
            const page = [...from]
                .filter((entry) => entry.updated > next)
                .sort((left, right) => left.updated - right.updated)
                .slice(0, count);
            result =
                query.get("type") === "UPDATED"
                    ? { updated: page.map(raw), deleted: [] }
                    : { updated: [], deleted: page.map(gone) };
        }
        return new Response(JSON.stringify({ result, success: true }), { status: 200 });
    }) as unknown as typeof fetch;
    return { asked, fetch: fetcher };
}

const T0 = Date.parse("2026-10-01T00:00:00.000Z");
const since = new Date(T0).toISOString();

describe("chat.syncMessages for a room far behind", () => {
    it("asks once, in the old form, when the answer is small", async () => {
        const stub = chatServer(
            [
                { _id: "m1", updated: T0 + 10 },
                { _id: "m2", updated: T0 + 20 }
            ],
            [{ _id: "d1", updated: T0 + 15 }],
            10
        );
        vi.stubGlobal("fetch", stub.fetch);
        const source = new RocketChatSource(
            readSettings({ url: "http://small.test", username: "a" }, { password: "p" })
        );

        const history = await source.fetchSince(room, 10, since);

        expect(stub.asked).toHaveLength(1);
        expect(history.messages.map((message) => message.id)).toEqual(["m1", "m2"]);
        expect(history.deletedIds).toEqual(["d1"]);
        expect(history.more).toBeUndefined();
    });

    it("walks an answer over the cap a page at a time, missing nothing at a shared millisecond", async () => {
        // 30 messages of 400 KB: 12 MB as one answer. Three share the millisecond a page ends on.
        const messages: Held[] = Array.from({ length: 30 }, (_, index) => ({
            _id: `m${index}`,
            updated: T0 + 1000 + index * 10
        }));
        messages[10]!.updated = messages[9]!.updated;
        messages[11]!.updated = messages[9]!.updated;
        const deleted: Held[] = Array.from({ length: 14 }, (_, index) => ({
            _id: `d${index}`,
            updated: T0 + 1005 + index * 20
        }));
        const stub = chatServer(messages, deleted, 400 * 1024);
        vi.stubGlobal("fetch", stub.fetch);
        const logged: string[] = [];
        const source = new RocketChatSource(
            readSettings({ url: "http://behind.test", username: "a" }, { password: "p" })
        );
        source.log = (message) => logged.push(message);

        const seen = new Set<string>();
        const gone = new Set<string>();
        let mark = since;
        let more = true;
        for (let round = 0; more && round < 20; round += 1) {
            const history = await source.fetchSince(room, 10, mark);
            history.messages.forEach((message) => seen.add(message.id));
            history.deletedIds.forEach((id) => gone.add(id));
            expect(history.mark >= mark).toBe(true);
            mark = history.mark;
            more = history.more === true;
        }

        expect(more).toBe(false);
        expect([...seen].sort()).toEqual(messages.map((message) => message._id).sort());
        expect([...gone].sort()).toEqual(deleted.map((entry) => entry._id).sort());
        expect(mark).toBe(new Date(T0 + 1000 + 29 * 10).toISOString());
        expect(logged.some((line) => /too far behind/.test(line))).toBe(true);
        // The old form was asked once, and never again while the room was being walked.
        expect(stub.asked.filter((query) => query.get("lastUpdate"))).toHaveLength(1);

        // Caught up: the next pass asks in the old form again.
        await source.fetchSince(room, 10, mark);
        expect(stub.asked.at(-1)!.get("lastUpdate")).toBe(mark);
    });

    it("gets past a page that is all one millisecond, and says what it skipped", async () => {
        const messages: Held[] = Array.from({ length: 25 }, (_, index) => ({
            _id: `r${index}`,
            updated: T0 + 500
        }));
        messages.push({ _id: "after", updated: T0 + 900 });
        const stub = chatServer(messages, [], 400 * 1024);
        vi.stubGlobal("fetch", stub.fetch);
        const logged: string[] = [];
        const source = new RocketChatSource(
            readSettings({ url: "http://renamed.test", username: "a" }, { password: "p" })
        );
        source.log = (message) => logged.push(message);

        const first = await source.fetchSince(room, 10, since);
        expect(first.more).toBe(true);
        expect(first.mark).toBe(new Date(T0 + 500).toISOString());
        expect(logged.some((line) => /share one millisecond/.test(line))).toBe(true);

        const second = await source.fetchSince(room, 10, first.mark);
        expect(second.messages.map((message) => message.id)).toEqual(["after"]);
        expect(second.more).toBeUndefined();
    });
});
