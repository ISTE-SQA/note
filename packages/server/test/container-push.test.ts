import { describe, expect, it } from "vitest";
import type { ChangeFeed } from "../src/containers/changes.js";
import type { Logger } from "../src/logger.js";
import { ContainerPush } from "../src/ws/containers.js";
import type { Connection } from "../src/ws/gateway.js";

/**
 * The push's own bound (M3, the 2026-09-08 protocol review), without a socket.
 *
 * A catch-up is dispatched outside the socket's ordered chain, which is what stops a first copy
 * holding somebody's keystroke behind it — and also meant nothing counted them. One connection
 * sending `containersSince` in a loop bought a full readable-set descent and a page of permission
 * resolution per copy, all at once, on the one read path that leaves the HTTP rate limiter behind on
 * purpose.
 *
 * The feed is faked because what is being tested is *how many of it run*, not what it answers.
 */
const log = { warn: () => {}, info: () => {}, debug: () => {}, error: () => {} } as unknown as Logger;

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

type Containers = ConstructorParameters<typeof ContainerPush>[2];

/** Every copy makes sure the reader has a root first; these tests are about what comes after it. */
const rooted = { ensureUserRoot: async () => ({ id: "root" }) } as unknown as Containers;

function connection(): Connection {
    return {
        principal: { userId: "019f0000-0000-7000-8000-0000000000ff" },
        socket: { readyState: 1, OPEN: 1 },
        sendRaw: () => {}
    } as unknown as Connection;
}

/** A feed whose first copy can be held open, so a second frame arrives while the first is running. */
function feed(asked: string[], held: Promise<void>): ChangeFeed {
    return {
        firstCopy: async () => {
            asked.push("everything");
            await held;
            return { rows: [], nextCursor: null, now: 1 };
        },
        since: async (_userId: string, watermark: number) => {
            asked.push(`since:${watermark}`);
            return { rows: [], removed: [], documents: [], watermark, now: 1, complete: true };
        }
    } as unknown as ChangeFeed;
}

describe("a peer that asks to be caught up more than once", () => {
    it("runs one at a time, and answers the newest rather than every one it overtook", async () => {
        const asked: string[] = [];
        let release = () => {};
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        const push = new ContainerPush({} as never, feed(asked, held), rooted, {} as never, log);
        const peer = connection();

        const first = push.catchUp(peer, 0);
        await tick();
        expect(asked).toEqual(["everything"]);

        // Two more while the first is still going.
        const second = push.catchUp(peer, 5);
        const third = push.catchUp(peer, 7);
        await tick();
        expect(asked).toEqual(["everything"]);

        release();
        await Promise.all([first, second, third]);

        /*
         * **Superseded, not queued.** A catch-up is a question about where the reader stands *now*,
         * so the newest frame is the only one worth answering and the one it overtook is answered by
         * it — a watermark of 5 is contained in the answer to 7. Queueing them would have made a
         * client's own loop the thing that decides how much work this process does.
         */
        expect(asked).toEqual(["everything", "since:7"]);
    });

    it("takes the next one normally once the last has finished", async () => {
        // The bound must not be a latch: a copy that ends leaves the connection able to ask again,
        // which is what a desktop does when its offline setting changes mid-connection (ADR 0140).
        const asked: string[] = [];
        const push = new ContainerPush({} as never, feed(asked, Promise.resolve()), rooted, {} as never, log);
        const peer = connection();

        await push.catchUp(peer, 0);
        await push.catchUp(peer, 3);

        expect(asked).toEqual(["everything", "since:3"]);
    });
});

/**
 * The other half of M1: **a set derived before a revoke is not one to go on answering from.**
 *
 * The filter in `ChangeFeed.firstCopy` is what makes a revoked grant safe; this is what stops the
 * rows being read at all. It hangs off the announce because that is the one funnel both halves of a
 * change reach — the local one and, over the bus, an instance that did not make it. `aclChanged` is
 * raised by the two ACL routes (`containers/routes.ts`), so this is wiring that fires.
 */
describe("a grant that changed somewhere on the instance", () => {
    function push(drops: { count: number }): ContainerPush {
        const feed = {
            forgetCopySets: () => {
                drops.count += 1;
            }
        } as unknown as ChangeFeed;
        return new ContainerPush({ all: () => [] } as never, feed, {} as never, {} as never, log);
    }

    it("drops the readable sets a copy in flight pages from", async () => {
        const drops = { count: 0 };
        await push(drops).announce({ containerId: "c", parentId: null, change: "aclChanged" });
        expect(drops.count).toBe(1);
    });

    it("leaves them alone for a change that cannot narrow what anybody reads", async () => {
        // A rename, and every other ordinary change. The sets are what keeps a copy proportional to
        // what a reader can see (ADR 0139); dropping them on anything that moves would be paying the
        // descent again for a title.
        const drops = { count: 0 };
        const pushing = push(drops);
        for (const change of ["created", "updated", "moved", "deleted", "restored"] as const) {
            await pushing.announce({ containerId: "c", parentId: null, change });
        }
        expect(drops.count).toBe(0);
    });
});

/**
 * The copy's two halves overlap (ADR 0141).
 *
 * A page is a recursive ACL scan — about 245 ms of server time for a thousand rows on the development
 * instance (ADR 0139) — and sending one is a socket waiting for the peer to acknowledge each frame.
 * Neither needs the other, because the cursor for the next page is in the page that just arrived. Run
 * one after the other they added up; this is what stops them.
 */
describe("a first copy", () => {
    it("reads the next page while the current one is being sent", async () => {
        // One ordered log, because what is being tested is the interleaving: a sequential copy would
        // record exactly the same events in a different order, and a per-list assertion cannot tell
        // the two apart.
        const events: string[] = [];

        const paging = {
            firstCopy: async (_userId: string, after: string | undefined) => {
                events.push(`read:${after ?? "first"}`);
                return { rows: [], nextCursor: after === undefined ? "cursor-1" : null, now: 1 };
            },
            since: async () => ({ rows: [], removed: [], documents: [], watermark: 0, now: 1, complete: true })
        } as unknown as ChangeFeed;

        const peer = {
            principal: { userId: "019f0000-0000-7000-8000-0000000000ff" },
            socket: { readyState: 1, OPEN: 1 },
            sendRaw: () => events.push("send")
        } as unknown as Connection;

        await new ContainerPush({} as never, paging, rooted, {} as never, log).catchUp(peer, 0);

        // The second read is started before the first page's frame goes out. Sequentially it would
        // land after it, which is the ordering this replaced: every page waited for the socket, and
        // every send waited for the database.
        expect(events).toEqual(["read:first", "read:cursor-1", "send", "send"]);
    });

    it("makes the reader's private root before it reads anything", async () => {
        /*
         * The root is created on first use, and since ADR 0141 the copy is the only first use a
         * person's shell makes. Without this a fresh account — the seed admin of a new instance —
         * was sent a complete copy with no root in it, and its sidebar drew a skeleton for ever.
         * Before the read rather than after, so the root is in the very copy that asked.
         */
        const events: string[] = [];
        const reading = {
            firstCopy: async () => {
                events.push("read");
                return { rows: [], nextCursor: null, now: 1 };
            },
            since: async () => {
                events.push("read");
                return { rows: [], removed: [], documents: [], watermark: 1, now: 1, complete: true };
            }
        } as unknown as ChangeFeed;
        const containers = {
            ensureUserRoot: async (userId: string) => {
                events.push(`root:${userId}`);
                return { id: "root" };
            }
        } as unknown as Containers;
        const peer = connection();
        const push = new ContainerPush({} as never, reading, containers, {} as never, log);

        await push.catchUp(peer, 0);
        // A catch-up too: a desktop copy that already holds a watermark reconnects with one.
        await push.catchUp(peer, 4);

        const root = "root:019f0000-0000-7000-8000-0000000000ff";
        expect(events).toEqual([root, "read", root, "read"]);
    });
});

/**
 * The `want` hint (ADR 0141): a client that has to draw something says which rows it needs, and gets
 * them ahead of the scan rather than somewhere inside it.
 */
describe("a copy that was asked for some containers first", () => {
    function push(sent: unknown[], rows: Record<string, unknown>): ContainerPush {
        const feed = {
            firstCopy: async () => ({ rows: [], nextCursor: null, now: 9 }),
            since: async () => ({ rows: [], removed: [], documents: [], watermark: 9, now: 9, complete: true })
        } as unknown as ChangeFeed;
        const containers = {
            ensureUserRoot: async () => ({ id: "root" }),
            get: async (_userId: string, id: string) => {
                const row = rows[id];
                if (!row) {
                    throw new Error("not readable");
                }
                return row;
            }
        } as unknown as Containers;
        return new ContainerPush({} as never, feed, containers, {} as never, log);
    }

    function peer(sent: unknown[]): Connection {
        return {
            principal: { userId: "019f0000-0000-7000-8000-0000000000ff" },
            socket: { readyState: 1, OPEN: 1 },
            sendRaw: (frame: unknown) => sent.push(frame)
        } as unknown as Connection;
    }

    it("sends them first, and does not call that the whole copy", async () => {
        const sent: any[] = [];
        await push(sent, { wanted: { id: "wanted" } }).catchUp(peer(sent), 0, false, ["wanted"]);

        expect(sent[0].rows.map((row: { id: string }) => row.id)).toEqual(["wanted"]);
        // Not `complete`: this is a prefix of the copy, and a client that took it for the whole
        // answer would conclude everything else had been deleted.
        expect(sent[0].complete).toBe(false);
        expect(sent[sent.length - 1].complete).toBe(true);
    });

    it("carries the client's own watermark, so the shortcut is not mistaken for progress", async () => {
        const sent: any[] = [];
        await push(sent, { wanted: { id: "wanted" } }).catchUp(peer(sent), 5, false, ["wanted"]);

        // A higher number here would skip whatever the feed is about to send; a lower one would undo
        // progress a reconnecting client had already made.
        expect(sent[0].watermark).toBe(5);
    });

    it("leaves out an id this reader may not see, rather than saying so", async () => {
        const sent: any[] = [];
        await push(sent, { mine: { id: "mine" } }).catchUp(peer(sent), 0, false, ["mine", "somebody-elses"]);

        // The ACL is the same one every other row goes through: ordering, never access.
        expect(sent[0].rows.map((row: { id: string }) => row.id)).toEqual(["mine"]);
    });

    it("sends nothing extra when nothing was asked for", async () => {
        const sent: any[] = [];
        await push(sent, {}).catchUp(peer(sent), 0, false, []);
        expect(sent.every((frame: { rows: unknown[] }) => frame.rows.length === 0)).toBe(true);
    });
});

/**
 * The top of every tree, ahead of the scan (ADR 0169).
 *
 * The scan is in id order, which is creation order, so a top-level folder made last month arrives at
 * the end of a twenty-thousand-row copy — and the sidebar cannot draw its top level until it has.
 */
describe("a first copy, before its scan", () => {
    const top = {
        ensureUserRoot: async () => ({ id: "root" }),
        roots: async () => [
            { id: "root", parentId: null },
            { id: "shared", parentId: null }
        ],
        children: async (_userId: string, parentId: string) => ({
            items: parentId === "root" ? [{ id: "folder", parentId: "root" }] : [],
            nextCursor: null
        })
    };

    function push(containers: object): ContainerPush {
        const feed = {
            firstCopy: async () => ({ rows: [], nextCursor: null, now: 9 }),
            since: async () => ({ rows: [], removed: [], documents: [], watermark: 9, now: 9, complete: true })
        } as unknown as ChangeFeed;
        return new ContainerPush({} as never, feed, containers as unknown as Containers, {} as never, log);
    }

    function peer(sent: unknown[]): Connection {
        return {
            principal: { userId: "019f0000-0000-7000-8000-0000000000ff" },
            socket: { readyState: 1, OPEN: 1 },
            sendRaw: (frame: unknown) => sent.push(frame)
        } as unknown as Connection;
    }

    it("sends every root and what is directly inside it first, and does not call that the copy", async () => {
        const sent: any[] = [];
        await push(top).catchUp(peer(sent), 0);

        expect(sent[0].rows.map((row: { id: string }) => row.id)).toEqual(["root", "shared", "folder"]);
        // A prefix, like `want`: a receiver that took it for the whole answer would drop everything else.
        expect(sent[0].complete).toBe(false);
        expect(sent[0].watermark).toBe(0);
        expect(sent[sent.length - 1].complete).toBe(true);
    });

    it("leaves a catch-up from a watermark alone, which already holds the top", async () => {
        const sent: any[] = [];
        await push(top).catchUp(peer(sent), 5);
        expect(sent.every((frame: { rows: unknown[] }) => frame.rows.length === 0)).toBe(true);
    });

    it("still copies everything when the top cannot be read", async () => {
        const sent: any[] = [];
        const failing = {
            ...top,
            roots: async () => {
                throw new Error("unavailable");
            }
        };
        await push(failing).catchUp(peer(sent), 0);
        expect(sent.map((frame: { complete: boolean }) => frame.complete)).toEqual([true]);
    });
});
