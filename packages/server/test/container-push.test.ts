import { afterEach, describe, expect, it, vi } from "vitest";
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
        const push = new ContainerPush({} as never, feed(asked, held), rooted, log);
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
        // which is what a desktop does when its offline setting changes mid-connection (ADR 0103).
        const asked: string[] = [];
        const push = new ContainerPush({} as never, feed(asked, Promise.resolve()), rooted, log);
        const peer = connection();

        await push.catchUp(peer, 0);
        await push.catchUp(peer, 3);

        expect(asked).toEqual(["everything", "since:3"]);
    });
});

/**
 * **What a catch-up held back is sent once it has settled** (ADR 0135).
 *
 * The feed stops short of revisions younger than the settle window, so a catch-up ends `complete`
 * behind the newest changes. What changed while the socket is up is pushed live; what changed just
 * before it connected used to wait for the next connection, and a copy that answers whole levels went
 * on without it.
 */
describe("a catch-up that stopped short of the settle window", () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    /** A feed level at each of `levels` in turn (the last one for ever), with `latest` drawn. */
    function settling(asked: string[], latest: number, levels: number[] = [5]): ChangeFeed {
        let answered = 0;
        return {
            settleMs: 1000,
            latest: async () => latest,
            since: async (_userId: string, watermark: number) => {
                asked.push(`since:${watermark}`);
                // Level short of `latest` whatever it was asked from: the rest is younger than the window.
                const level = levels[Math.min(answered++, levels.length - 1)]!;
                return { rows: [], removed: [], documents: [], watermark: level, now: level, complete: true };
            }
        } as unknown as ChangeFeed;
    }

    it("is caught up once more from where it stopped, after the window", async () => {
        vi.useFakeTimers();
        const asked: string[] = [];
        const push = new ContainerPush({} as never, settling(asked, 9, [5, 9]), rooted, log);
        const peer = connection();

        await push.catchUp(peer, 3);
        expect(asked).toEqual(["since:3"]);

        await vi.advanceTimersByTimeAsync(2500);
        expect(asked).toEqual(["since:3", "since:5"]);

        // Level with where the feed stood when it asked: everything newer is pushed live.
        await vi.advanceTimersByTimeAsync(10_000);
        expect(asked).toEqual(["since:3", "since:5"]);
    });

    it("looks again while a writer still in flight holds the feed short, up to a bound", async () => {
        vi.useFakeTimers();
        const asked: string[] = [];
        const push = new ContainerPush({} as never, settling(asked, 9, [5, 5, 7, 7]), rooted, log);

        await push.catchUp(connection(), 3);
        await vi.advanceTimersByTimeAsync(5 * 2000);
        expect(asked).toEqual(["since:3", "since:5", "since:5", "since:7", "since:7", "since:7"]);

        // Never reaching 9, it stops after ten looks rather than following the socket for ever.
        await vi.advanceTimersByTimeAsync(60_000);
        expect(asked.length).toBe(11);
    });

    it("is left alone when nothing was held back", async () => {
        vi.useFakeTimers();
        const asked: string[] = [];
        const push = new ContainerPush({} as never, settling(asked, 5), rooted, log);

        await push.catchUp(connection(), 3);
        await vi.advanceTimersByTimeAsync(5000);
        expect(asked).toEqual(["since:3"]);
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
        return new ContainerPush({ all: () => [] } as never, feed, {} as never, log);
    }

    it("drops the readable sets a copy in flight pages from", async () => {
        const drops = { count: 0 };
        await push(drops).announce({ containerId: "c", parentId: null, change: "aclChanged" });
        expect(drops.count).toBe(1);
    });

    it("leaves them alone for a change that cannot narrow what anybody reads", async () => {
        // A rename, and every other ordinary change. The sets are what keeps a copy proportional to
        // what a reader can see (ADR 0103); dropping them on anything that moves would be paying the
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
 * The copy's two halves overlap (ADR 0135).
 *
 * A page is a recursive ACL scan — about 245 ms of server time for a thousand rows on the development
 * instance (ADR 0103) — and sending one is a socket waiting for the peer to acknowledge each frame.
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

        await new ContainerPush({} as never, paging, rooted, log).catchUp(peer, 0);

        // The second read is started before the first page's frame goes out. Sequentially it would
        // land after it, which is the ordering this replaced: every page waited for the socket, and
        // every send waited for the database.
        expect(events).toEqual(["read:first", "read:cursor-1", "send", "send"]);
    });

    it("makes the reader's private root before it reads anything", async () => {
        /*
         * The root is created on first use, and since ADR 0135 the copy is the only first use a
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
        const push = new ContainerPush({} as never, reading, containers, log);

        await push.catchUp(peer, 0);
        // A catch-up too: a desktop copy that already holds a watermark reconnects with one.
        await push.catchUp(peer, 4);

        const root = "root:019f0000-0000-7000-8000-0000000000ff";
        expect(events).toEqual([root, "read", root, "read"]);
    });
});

/**
 * The top of every tree, ahead of the scan (ADR 0103).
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
        return new ContainerPush({} as never, feed, containers as unknown as Containers, log);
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
        // A prefix: a receiver that took it for the whole answer would drop everything else.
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

/**
 * What an announce says to a reader who cannot read the container (M7, the 2026-09-17 review; ADR
 * 0103), and that every announce is marked live (L5). The socket-level half, with a real share and a
 * real move, is in `container-push.integration.test.ts`.
 */
describe("an announce to readers", () => {
    function announcer(readable: Set<string>, sent: Map<string, any[]>): ContainerPush {
        const sockets = ["reader", "stranger"].map((userId) => {
            sent.set(userId, []);
            return {
                principal: { userId },
                socket: { readyState: 1, OPEN: 1 },
                sendRaw: (frame: unknown) => sent.get(userId)!.push(frame)
            } as unknown as Connection;
        });
        const containers = {
            get: async (userId: string, id: string) => {
                if (!readable.has(userId)) {
                    throw new Error("not found");
                }
                return { id, parentId: null };
            }
        } as unknown as Containers;
        const feed = { forgetCopySets: () => {} } as unknown as ChangeFeed;
        return new ContainerPush({ all: () => sockets } as never, feed, containers, log);
    }

    it("names the container as unreadable to whoever cannot read it after a move or a grant change", async () => {
        for (const change of ["moved", "aclChanged"] as const) {
            const sent = new Map<string, any[]>();
            await announcer(new Set(["reader"]), sent).announce({ containerId: "c", parentId: null, change });

            expect(sent.get("stranger")).toEqual([
                expect.objectContaining({ rows: [], unreadable: ["c"], live: true, watermark: 0, complete: true })
            ]);
            // The reader who still reads it is sent the row, and no id.
            expect(sent.get("reader")).toHaveLength(1);
            expect(sent.get("reader")![0].unreadable).toBeUndefined();
            expect(sent.get("reader")![0].rows.map((row: { id: string }) => row.id)).toEqual(["c"]);
        }
    });

    it("says nothing to a reader who cannot read an ordinary change", async () => {
        for (const change of ["created", "updated", "deleted", "restored"] as const) {
            const sent = new Map<string, any[]>();
            await announcer(new Set(["reader"]), sent).announce({ containerId: "c", parentId: null, change });
            expect(sent.get("stranger")).toEqual([]);
        }
    });

    it("marks every row it sends as live, and keeps the fields an installed app reads", async () => {
        const sent = new Map<string, any[]>();
        await announcer(new Set(["reader", "stranger"]), sent).announce({
            containerId: "c",
            parentId: null,
            change: "updated"
        });
        for (const frames of sent.values()) {
            expect(frames).toEqual([expect.objectContaining({ live: true, watermark: 0, complete: true })]);
            expect("unreadable" in frames[0]).toBe(false);
        }
    });

    it("does not mark a catch-up's own frames live", async () => {
        const sent: any[] = [];
        const feed = {
            firstCopy: async () => ({ rows: [], nextCursor: null, now: 3 }),
            since: async () => ({ rows: [], removed: [], documents: [], watermark: 3, now: 3, complete: true })
        } as unknown as ChangeFeed;
        const peer = {
            principal: { userId: "019f0000-0000-7000-8000-0000000000fe" },
            socket: { readyState: 1, OPEN: 1 },
            sendRaw: (frame: unknown) => sent.push(frame)
        } as unknown as Connection;
        await new ContainerPush({} as never, feed, rooted, log).catchUp(peer, 2);
        expect(sent).toHaveLength(1);
        expect("live" in sent[0]).toBe(false);
    });
});

/**
 * The catch-up budget (L8, the 2026-09-17 review): per account, across that account's sockets.
 *
 * `running` already holds one connection to one catch-up at a time; what it cannot see is a second
 * socket, or the same socket asking again the moment the last answer finished.
 */
describe("an account that asks to be caught up in a loop", () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    function counting(asked: string[]): ChangeFeed {
        return {
            since: async (userId: string, watermark: number) => {
                asked.push(userId);
                return { rows: [], removed: [], documents: [], watermark, now: 1, complete: true };
            }
        } as unknown as ChangeFeed;
    }

    function socketOf(userId: string): Connection {
        return {
            principal: { userId },
            socket: { readyState: 1, OPEN: 1 },
            sendRaw: () => {}
        } as unknown as Connection;
    }

    it("runs a person's worth at once, then waits for the budget, across every socket the account has", async () => {
        vi.useFakeTimers();
        const asked: string[] = [];
        const push = new ContainerPush({} as never, counting(asked), rooted, log);
        const account = "budget-account";

        // Twenty sockets reconnecting at once — a network drop under a busy person — all answered.
        for (let socket = 0; socket < 20; socket += 1) {
            await push.catchUp(socketOf(account), 5);
        }
        expect(asked.filter((userId) => userId === account)).toHaveLength(20);

        // The twenty-first, on yet another socket, waits for a token rather than running.
        const late = push.catchUp(socketOf(account), 5);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(asked.filter((userId) => userId === account)).toHaveLength(20);

        // Another account is not held up by this one.
        await push.catchUp(socketOf("budget-other"), 5);
        expect(asked).toContain("budget-other");

        await vi.advanceTimersByTimeAsync(1_500);
        await late;
        expect(asked.filter((userId) => userId === account)).toHaveLength(21);
    });

    it("drops what it was waiting for when the socket closes meanwhile", async () => {
        vi.useFakeTimers();
        const asked: string[] = [];
        const push = new ContainerPush({} as never, counting(asked), rooted, log);
        const account = "budget-closing";
        for (let socket = 0; socket < 20; socket += 1) {
            await push.catchUp(socketOf(account), 5);
        }
        const closing = { ...socketOf(account), socket: { readyState: 1, OPEN: 1 } } as unknown as Connection;
        const late = push.catchUp(closing, 5);
        (closing.socket as unknown as { readyState: number }).readyState = 3;
        await vi.advanceTimersByTimeAsync(5_000);
        await late;
        expect(asked).toHaveLength(20);
    });
});

/**
 * Where a browser tab resumes from after its socket drops (ADR 0135 §6): the feed's settled position,
 * sent with every `welcome` and every quiet socket's `pong`. One answer for every socket, briefly.
 */
describe("the position a tab resumes from", () => {
    it("asks the feed once for every socket that asks at once, and again once the answer is old", async () => {
        let asked = 0;
        const feed = { now: async () => ++asked * 100 } as unknown as ChangeFeed;
        const push = new ContainerPush({} as never, feed, {} as never, log);

        const together = await Promise.all([push.position(1_000), push.position(1_000), push.position(1_000)]);
        expect(together).toEqual([100, 100, 100]);
        expect(await push.position(5_999)).toBe(100);
        expect(asked).toBe(1);

        expect(await push.position(6_000)).toBe(200);
        expect(asked).toBe(2);
    });
});

/** The row side of a destroyed container: a removal, to a reader of its parent (2026-12-14). */
describe("a container that was destroyed", () => {
    const parentId = "019f0000-0000-7000-8000-0000000000bb";
    const containerId = "019f0000-0000-7000-8000-0000000000aa";

    function pushTo(readable: Set<string>) {
        const sent: unknown[] = [];
        const socket = { ...connection(), sendRaw: (frame: unknown) => sent.push(frame) } as unknown as Connection;
        const registry = { all: () => [socket] };
        const containers = {
            get: async (_user: string, id: string) => {
                if (!readable.has(id)) {
                    throw new Error("not found");
                }
                return { id };
            }
        } as unknown as Containers;
        return { push: new ContainerPush(registry as never, {} as ChangeFeed, containers, log), sent };
    }

    it("is sent as a removal to somebody who may read where it was", async () => {
        const { push, sent } = pushTo(new Set([parentId]));
        await push.announce({ containerId, parentId, change: "deleted" });
        expect(sent).toHaveLength(1);
        const frame = typeof sent[0] === "string" ? JSON.parse(sent[0]) : sent[0];
        expect(frame).toMatchObject({ rows: [], removed: [containerId], live: true });
    });

    it("is sent to nobody who could not", async () => {
        const { push, sent } = pushTo(new Set());
        await push.announce({ containerId, parentId, change: "deleted" });
        expect(sent).toEqual([]);
    });
});
