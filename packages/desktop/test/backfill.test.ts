import { beforeEach, describe, expect, it, vi } from "vitest";
import { Backfill, completedAtKey, walkKey, walkVersion } from "../src/store/backfill.js";

/**
 * The walk behind "Everything" (ADR 0041).
 *
 * Driven against a fake server rather than a real one: what is being checked is which URLs it asks
 * for and which it does not, and that is a claim about the walk, not about the platform. The one that
 * matters most is the negative — a mirrored wiki or chat room must be copied exactly as far as it has
 * been mirrored, and a walk that reached for a refresh would grow the instance instead of copying it.
 *
 * **What a fake server cannot tell you, and did not.** This file asserted that the walk copies the
 * documents, and it did — into a fake that answered `200` to `GET /api/containers/:id/crdt`. The real
 * route wanted a plugin service token and the walk carries the window's user bearer, so on a real
 * instance every one of those requests was refused, the walk reported itself finished, and every
 * container somebody had not already opened opened blank offline. The claim that the *platform* hands
 * these bytes to a user therefore cannot live here: it is pinned in
 * `packages/server/test/crdt.integration.test.ts`, against the real ACL.
 */

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;

/** A tree: a root with two children, one of which carries a file. */
function server(): Map<string, unknown> {
    return new Map<string, unknown>([
        ["/api/plugins", []],
        ["/api/containers/roots", [{ id: "root", type: "directory", hasChildren: true }]],
        ["/api/containers/root", { id: "root", type: "directory" }],
        ["/api/containers/root/text", { text: "Home", source: "platform" }],
        ["/api/containers/root/blobs", []],
        [
            "/api/containers/root/children?limit=200",
            {
                items: [
                    { id: "doc", type: "document", hasChildren: false },
                    { id: "file", type: "file", hasChildren: false }
                ],
                nextCursor: null
            }
        ],
        ["/api/containers/doc", { id: "doc", type: "document" }],
        ["/api/containers/doc/text", { text: "a document", source: "platform" }],
        ["/api/containers/doc/blobs", []],
        ["/api/containers/doc/children?limit=200", { items: [], nextCursor: null }],
        ["/api/containers/file", { id: "file", type: "file" }],
        ["/api/containers/file/text", { text: "a file", source: "platform" }],
        ["/api/containers/file/blobs", [{ id: "blob-1", size: 4 }]],
        ["/api/blobs/blob-1/content?containerId=file", "PDF!"],
        ["/api/containers/file/children?limit=200", { items: [], nextCursor: null }],
        // The documents. A container with no document of a kind answers with an empty snapshot,
        // which is the ordinary case and must not be applied as if it were one.
        [
            "/api/containers/doc/crdt?kind=content",
            { snapshot: Buffer.from("loro").toString("base64"), schema: "document@1" }
        ],
        ["/api/containers/root/crdt?kind=content", { snapshot: "", schema: null }],
        ["/api/containers/root/crdt?kind=tree", { snapshot: Buffer.from("tree").toString("base64"), schema: null }]
    ]);
}

interface Harness {
    asked: string[];
    kept: Map<string, { body: Buffer; fetchedAt: number }>;
    meta: Map<string, string>;
    applied: { id: string; kind: string }[];
    make(overrides?: { rows?: Map<string, unknown>; status?: (path: string) => number }): Backfill;
}

function harness(): Harness {
    const asked: string[] = [];
    const kept = new Map<string, { body: Buffer; fetchedAt: number }>();
    const meta = new Map<string, string>();
    const applied: { id: string; kind: string }[] = [];

    return {
        asked,
        kept,
        meta,
        applied,
        make(overrides = {}) {
            const rows = overrides.rows ?? server();
            return new Backfill({
                warm: async (path, options) => {
                    asked.push(path);
                    const status = overrides.status?.(path);
                    if (status && status !== 200) {
                        return { status, body: Buffer.from("{}") };
                    }
                    if (!rows.has(path)) {
                        return { status: 404, body: Buffer.from("{}") };
                    }
                    const value = rows.get(path);
                    const body = Buffer.from(typeof value === "string" ? value : JSON.stringify(value));
                    // As `LocalOrigin.warm` does: an answer the caller asked not to keep is fetched
                    // and handed back, and no row is written for it.
                    if (options?.keep !== false) {
                        kept.set(path, { body, fetchedAt: Date.now() });
                    }
                    return { status: 200, body };
                },
                held: (path) => kept.get(path),
                keep: (path, _contentType, body) => void kept.set(path, { body, fetchedAt: Date.now() }),
                store: {
                    meta: (key) => meta.get(key),
                    setMeta: (key, value) => void meta.set(key, value)
                },
                documents: {
                    apply: (id, kind) => {
                        applied.push({ id, kind });
                        return true;
                    }
                },
                log,
                sleep: async () => {},
                burstPerSecond: 1000
            });
        }
    };
}

/** A pass is started, not awaited — this is the "it has stopped running" the tests wait on. */
async function settle(backfill: Backfill): Promise<void> {
    for (let i = 0; i < 200; i += 1) {
        if (backfill.progress().state !== "running") {
            return;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`the pass never finished: ${JSON.stringify(backfill.progress())}`);
}

beforeEach(() => vi.clearAllMocks());

describe("the local copy's walk", () => {
    it("copies the tree, the text, the blobs and the documents", async () => {
        const it_ = harness();
        const backfill = it_.make();
        backfill.start();
        await settle(backfill);

        expect(backfill.progress().state).toBe("done");
        // Every container reached, including the two that were only ever a line in a listing.
        expect(backfill.progress().containers).toBe(3);
        // The denominator the bar is drawn against: everything the walk knows exists.
        expect(backfill.progress().discovered).toBe(3);
        expect(it_.asked).toContain("/api/containers/roots");
        expect(it_.asked).toContain("/api/containers/doc/text");
        // The rows came out of the listings that named them rather than one request each…
        expect(it_.asked).not.toContain("/api/containers/doc");
        expect(it_.kept.get("/api/containers/doc")?.body.toString()).toContain('"type":"document"');
        // …and a leaf has no tree document, so nobody asks it for one.
        expect(it_.asked).not.toContain("/api/containers/doc/crdt?kind=tree");
        // The blob, under the URL the shell itself builds — `containerId` and all, because the store
        // is keyed by path *and* query and any other URL is a row nothing will ever read.
        expect(it_.asked).toContain("/api/blobs/blob-1/content?containerId=file");
        expect(it_.kept.has("/api/blobs/blob-1/content?containerId=file")).toBe(true);
        // Snapshots go into the peer, not into the response cache.
        const applied = it_.applied.map((entry) => `${entry.id}:${entry.kind}`);
        expect(applied).toContain("doc:content");
        expect(applied).toContain("root:tree");
        // An empty snapshot is a container with no document of that kind, not a document to apply.
        expect(applied).not.toContain("root:content");
        expect(it_.meta.get(completedAtKey)).toBeTruthy();
    });

    /**
     * The documents go in the peer and **only** in the peer.
     *
     * Kept in the response cache as well they would be a second copy of every document on the
     * instance — base64, a third larger than the bytes the peer holds, under a URL nothing reads: the
     * shell asks for documents over the socket, never over HTTP.
     */
    it("puts the documents in the peer without keeping a second copy of them", async () => {
        const it_ = harness();
        const backfill = it_.make();
        backfill.start();
        await settle(backfill);

        expect(it_.asked).toContain("/api/containers/doc/crdt?kind=content");
        expect(it_.applied.map((entry) => `${entry.id}:${entry.kind}`)).toContain("doc:content");
        // Two documents applied: `doc`'s content and `root`'s tree. `root`'s content was empty.
        expect(backfill.progress().documents).toBe(2);
        for (const path of [...it_.kept.keys()]) {
            expect(path).not.toContain("/crdt");
        }
    });

    /**
     * The bug this whole file missed, as a test that fails without the fix.
     *
     * A walk that cannot fetch documents still copies rows, listings, projections and blobs, so it
     * looks exactly like a walk that worked: `done`, no failure, a full progress bar. The only
     * difference visible from outside is that every container opens empty offline. So the refusal is
     * said out loud — once, because there is one of these per container and a line each would be the
     * copy's own noise — and `documents` stays at zero for anybody counting.
     */
    it("says so when the server will not give it the documents", async () => {
        const it_ = harness();
        const backfill = it_.make({ status: (path) => (path.includes("/crdt") ? 401 : 200) });
        backfill.start();
        await settle(backfill);

        // The rest of the copy is still worth having, so the pass finishes.
        expect(backfill.progress().state).toBe("done");
        expect(backfill.progress().containers).toBe(3);
        expect(it_.applied).toEqual([]);
        expect(backfill.progress().documents).toBe(0);
        const said = (log.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls;
        expect(said).toHaveLength(1);
        expect(String(said[0]?.[1])).toContain("open empty offline");
    });

    /**
     * A watermark is a claim about a walk, and it is only as good as what that walk was fetching.
     *
     * Version 1 could not fetch a document at all. Left to the ordinary rule — "a pass that finished
     * in the last six hours is left alone" — somebody who had already chosen "Everything" and already
     * waited for it would install the fix and then wait up to six hours more before their copy had a
     * single document in it. An older walk's watermark is treated as no watermark.
     */
    it("walks again when the last pass predates the documents", async () => {
        const it_ = harness();
        it_.meta.set(completedAtKey, new Date().toISOString());

        expect(it_.make().completedAt()).toBeUndefined();

        it_.meta.set(walkKey, String(walkVersion));
        expect(it_.make().completedAt()).toBeTruthy();
    });

    /**
     * The reason this class is careful about which endpoints exist.
     *
     * A MediaWiki site and a RocketChat room hold what somebody has actually read; the rest is
     * upstream, behind `mirror`, `refresh` and the plugins' own `search`. A walk that touched those
     * would not be copying this instance onto the machine, it would be pulling somebody's whole wiki
     * into Note because of a checkbox about disk space.
     */
    it("never asks for anything that would pull from an upstream system", async () => {
        const it_ = harness();
        const backfill = it_.make();
        backfill.start();
        await settle(backfill);

        for (const path of it_.asked) {
            expect(path).not.toMatch(/\/(mirror|refresh|fetchAll)\b/);
            expect(path).not.toMatch(/\/search\b/);
            expect(path.startsWith("/api/")).toBe(true);
        }
    });

    it("skips what the copy already holds, and still walks through it", async () => {
        const it_ = harness();
        await settle(
            (() => {
                const first = it_.make();
                first.start();
                return first;
            })()
        );

        const asked = it_.asked.length;
        it_.asked.length = 0;
        const second = it_.make();
        second.start();
        await settle(second);

        // Nothing was fetched twice…
        expect(it_.asked.filter((path) => !path.includes("/crdt"))).toEqual([]);
        expect(second.progress().skipped).toBeGreaterThan(0);
        // …and the walk still reached every container, which is what makes a stopped pass resumable:
        // the listings are read back out of the copy rather than skipped past.
        expect(second.progress().containers).toBe(3);
        expect(asked).toBeGreaterThan(0);
    });

    it("waits out a rate limit rather than pushing through it", async () => {
        const it_ = harness();
        const waits: number[] = [];
        let limited = false;
        const backfill = new Backfill({
            warm: async (path) => {
                it_.asked.push(path);
                if (path === "/api/containers/roots" && !limited) {
                    limited = true;
                    return { status: 429, body: Buffer.from(JSON.stringify({ retryAfter: 2 })) };
                }
                const rows = server();
                const value = rows.get(path);
                return value === undefined
                    ? { status: 404, body: Buffer.from("{}") }
                    : {
                          status: 200,
                          body: Buffer.from(typeof value === "string" ? value : JSON.stringify(value))
                      };
            },
            held: () => undefined,
            keep: () => {},
            store: { meta: () => undefined, setMeta: () => {} },
            log,
            sleep: async (ms) => void waits.push(ms),
            burstPerSecond: 1000
        });
        backfill.start();
        await settle(backfill);

        // The server said two seconds, so it waited two seconds — not the default minute, and not
        // nothing.
        expect(waits).toContain(2000);
        expect(backfill.progress().state).toBe("done");
        expect(backfill.progress().containers).toBe(3);
    });

    /**
     * The pacing, which is the whole answer to "why is this so slow": it is not a constant, it is
     * what the server says is left. While the budget is fat the walk does not wait at all; when it
     * is down to the reserve it sleeps until the window turns over rather than earning a 429.
     */
    it("spends the budget the server reports, and waits for the next one", async () => {
        const waits: number[] = [];
        const rows = server();
        let remaining = 30;
        const backfill = new Backfill({
            warm: async (path) => {
                remaining -= 1;
                const value = rows.get(path);
                return {
                    status: 200,
                    body: Buffer.from(
                        value === undefined ? "{}" : typeof value === "string" ? value : JSON.stringify(value)
                    ),
                    rate: { limit: 200, remaining, resetSeconds: 45 }
                };
            },
            held: () => undefined,
            keep: () => {},
            store: { meta: () => undefined, setMeta: () => {} },
            log,
            sleep: async (ms) => void waits.push(ms),
            burstPerSecond: 1000
        });
        backfill.start();
        await settle(backfill);

        // A reserve of 20 out of 200, so it runs freely down to there and then waits the window out.
        const long = waits.filter((ms) => ms > 10_000);
        expect(long.length).toBeGreaterThan(0);
        expect(long[0]).toBeGreaterThanOrEqual(44_000);
        expect(backfill.progress().state).toBe("done");
    });

    it("stops where it is asked to, and does not claim it finished", async () => {
        const it_ = harness();
        const backfill = it_.make();
        backfill.start();
        backfill.stop();
        await settle(backfill);

        expect(backfill.progress().state).toBe("idle");
        expect(backfill.progress().message).toContain("carries on");
        expect(it_.meta.get(completedAtKey)).toBeUndefined();
    });

    /**
     * The walk carries the window's bearer, so before the window has made a request there is nothing
     * to ask with. That is "not yet", not "failed": no watermark is written and the next tick tries
     * again.
     */
    it("stands down when there is no credential yet", async () => {
        const backfill = new Backfill({
            warm: async () => undefined,
            held: () => undefined,
            keep: () => {},
            store: { meta: () => undefined, setMeta: () => expect.unreachable("no watermark without a pass") },
            log,
            sleep: async () => {},
            burstPerSecond: 1000
        });
        backfill.start();
        await settle(backfill);

        // Not "paused": the panel has to be able to say what it is waiting for.
        expect(backfill.progress().state).toBe("idle");
        expect(backfill.progress().message).toContain("signed-in window");
    });
});
