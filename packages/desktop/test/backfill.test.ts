import { beforeEach, describe, expect, it, vi } from "vitest";
import { Backfill, completedAtKey } from "../src/store/backfill.js";

/**
 * The walk behind "Everything" (ADR 0041).
 *
 * Driven against a fake server rather than a real one: what is being checked is which URLs it asks
 * for and which it does not, and that is a claim about the walk, not about the platform. The one that
 * matters most is the negative — a mirrored wiki or chat room must be copied exactly as far as it has
 * been mirrored, and a walk that reached for a refresh would grow the instance instead of copying it.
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
                warm: async (path) => {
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
                    kept.set(path, { body, fetchedAt: Date.now() });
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
