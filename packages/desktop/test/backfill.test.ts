import { NOTIFICATION_PAGE_SIZE } from "@note/protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    Backfill,
    completedAtKey,
    sharesKey,
    walkKey,
    walkVersion,
    watermarkKey,
    type BackfillOptions,
    type BackfillProgress
} from "../src/store/backfill.js";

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
        ["/api/plugins/runtime", []],
        // The clock (ADR 0103). A full pass reads it once, before walking, to learn the watermark it
        // will store afterwards.
        [
            "/api/containers/changes?limit=1&since=0",
            { rows: [], documents: [], watermark: 0, now: 900, complete: true }
        ],
        // Titled, as a real listing is: the walk reads the title out of the row it was named in, and
        // it is what a panel says it is copying.
        ["/api/containers/roots", [{ id: "root", type: "directory", title: "Home", hasChildren: true }]],
        ["/api/containers/root", { id: "root", type: "directory" }],
        ["/api/containers/root/text", { text: "Home", source: "platform" }],
        ["/api/containers/root/blobs", []],
        [
            "/api/containers/root/children?limit=200",
            {
                items: [
                    { id: "doc", type: "document", title: "A document", hasChildren: false },
                    { id: "file", type: "file", title: "A file", hasChildren: false }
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
        ["/api/blobs/blob-1/source?containerId=file", { containerId: "doc" }],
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
    /** What the local peer already holds, as `"<id>|<kind>"`. See ADR 0103: the walk skips these. */
    peerHolds: Set<string>;
    /** What the copy holds a row for, and what the walk's removal sweep dropped. */
    /** What the copy believes it holds. Ids of the form `parent/child` make a subtree. */
    known: Set<string>;
    forgotten: string[];
    make(overrides?: {
        rows?: Map<string, unknown>;
        status?: (path: string) => number;
        /** Every report the pass made, for a test about what it says rather than what it copies. */
        onProgress?: (progress: BackfillProgress) => void;
        /** Whether this request gets no answer at all — a timeout, a reset — rather than a status. */
        unanswered?: (path: string) => boolean;
        /** The pass's own sleeps, for a test about how long it waited. */
        sleep?: (ms: number) => Promise<void>;
        /** Each page of the change feed, once it is in the copy. What the windows are told from. */
        copied?: BackfillOptions["copied"];
        /** What a share reconcile that found something tells the windows through. */
        sharesMoved?: BackfillOptions["sharesMoved"];
    }): Backfill;
}

/**
 * Both doors, one implementation.
 *
 * The walk fetches through `warm` (kept) and `peek` (not kept), and a test about pacing, a rate
 * limit or a missing credential cares about neither distinction — but it must still supply both, and
 * that is the point: while this was one method with a `keep` flag, main.ts's `(path) => warm(path)`
 * dropped the flag and every harness here went on honouring it. A missing method does not compile
 * away quietly.
 */
function fetching<T>(answer: (path: string) => T): { warm: (path: string) => T; peek: (path: string) => T } {
    return { warm: answer, peek: answer };
}

/**
 * The batch routes, answered out of the per-container fixtures — what the real platform does.
 *
 * `undefined` for anything that is not one of them, so the caller falls through to the map.
 */
/**
 * The fake instance answering one path — the batch routes composed, everything else looked up.
 *
 * Shared by every fetcher in this file so that no test can accidentally exercise a server that has
 * only half the routes: the pacing tests built their own lookup, and when the walk started asking
 * batched they quietly walked a one-container instance while still asserting about three.
 */
function serve(
    rows: Map<string, unknown>,
    path: string,
    status: (path: string) => number | undefined = () => 200
): { status: number; body: Buffer } {
    const batched = composeBatch(path, rows, status);
    if (batched) {
        return { status: 200, body: Buffer.from(JSON.stringify(batched)) };
    }
    const value = rows.get(path);
    return value === undefined
        ? { status: 404, body: Buffer.from("{}") }
        : { status: 200, body: Buffer.from(typeof value === "string" ? value : JSON.stringify(value)) };
}

function composeBatch(path: string, rows: Map<string, unknown>, status: (path: string) => number | undefined): unknown {
    const [pathname, search] = path.split("?");
    const query = new URLSearchParams(search ?? "");
    const ids = (query.get("ids") ?? "").split(",").filter(Boolean);
    /*
     * An id whose own route would refuse is **left out**, which is what the platform does with a
     * container the caller may not read — and what lets a test still say "this one is gone" by
     * refusing its single URL. A batch that ignored the refusal would be a fake more permissive than
     * the server, which is the one way a harness like this can lie.
     */
    const readable = (of: string) => rows.has(of) && (status(of) ?? 200) === 200;
    const gather = (of: (id: string) => string) =>
        ids
            .map((id) => (readable(of(id)) ? { id, ...(rows.get(of(id)) as Record<string, unknown>) } : undefined))
            .filter((entry) => entry !== undefined);
    switch (pathname) {
        case "/api/containers/texts":
            return { items: gather((id) => `/api/containers/${id}/text`) };
        case "/api/containers/blobs":
            return {
                items: ids
                    .map((id) =>
                        readable(`/api/containers/${id}/blobs`)
                            ? { id, blobs: rows.get(`/api/containers/${id}/blobs`) }
                            : undefined
                    )
                    .filter((entry) => entry !== undefined)
            };
        case "/api/containers/crdt":
            return { items: gather((id) => `/api/containers/${id}/crdt?kind=${query.get("kind")}`), remaining: [] };
        case "/api/containers/children": {
            const parents = (query.get("parents") ?? "").split(",").filter(Boolean);
            const limit = query.get("limit");
            return {
                items: parents
                    .map((id) => {
                        const of = `/api/containers/${id}/children?limit=${limit}`;
                        return readable(of) ? { id, ...(rows.get(of) as Record<string, unknown>) } : undefined;
                    })
                    .filter((entry) => entry !== undefined)
            };
        }
        default:
            return undefined;
    }
}

function harness(): Harness {
    const asked: string[] = [];
    const kept = new Map<string, { body: Buffer; fetchedAt: number }>();
    const meta = new Map<string, string>();
    const applied: { id: string; kind: string }[] = [];
    const peerHolds = new Set<string>();
    const known = new Set<string>();
    const forgotten: string[] = [];

    return {
        asked,
        kept,
        meta,
        applied,
        peerHolds,
        known,
        forgotten,
        /**
         * Forgets where this copy stood, so the next pass walks the tree again.
         *
         * Since ADR 0103 the instance is walked **once per copy** — a pass that holds a watermark reads
         * the change feed and nothing else. The tests below are about the walk itself: that it reads
         * its listings from the server rather than from its own copy, that it resumes, that it takes a
         * refusal at its word. The only real situation in which that code runs twice is an interrupted
         * first copy, and this is how a test says so.
         */
        freshCopy() {
            meta.delete(watermarkKey);
            meta.delete(walkKey);
            meta.delete(sharesKey);
        },
        make(overrides = {}) {
            const rows = overrides.rows ?? server();
            const answer = (path: string, keep: boolean) => {
                asked.push(path);
                if (overrides.unanswered?.(path)) {
                    throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
                }
                const status = overrides.status?.(path);
                if (status && status !== 200) {
                    return { status, body: Buffer.from("{}") };
                }
                /*
                 * The batched reads (ADR 0132), **composed from the per-container rows above** rather
                 * than listed as fixtures of their own.
                 *
                 * That is the point: the fixture describes an instance, once, and this fake serves it
                 * in both shapes exactly as the platform does. A second set of fixtures for the batch
                 * URLs would be a fake that can agree with itself while the two routes disagree — and
                 * the whole reason to batch is that the batched answer is the same answer.
                 */
                const batched = composeBatch(path, rows, (of) => overrides.status?.(of));
                if (batched) {
                    return { status: 200, body: Buffer.from(JSON.stringify(batched)) };
                }
                if (!rows.has(path)) {
                    return { status: 404, body: Buffer.from("{}") };
                }
                const value = rows.get(path);
                const body = Buffer.from(typeof value === "string" ? value : JSON.stringify(value));
                if (keep) {
                    kept.set(path, { body, fetchedAt: Date.now() });
                }
                return { status: 200, body };
            };
            return new Backfill({
                warm: async (path) => answer(path, true),
                // `LocalOrigin.peek`: fetched, handed back, and no row written for it. A method of its
                // own precisely so that a harness cannot be more faithful than the wiring — which is
                // what happened while this was `warm(path, { keep: false })` and main.ts's arrow took
                // one argument.
                peek: async (path) => answer(path, false),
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
                    },
                    has: (id, kind) => peerHolds.has(`${id}|${kind}`)
                },
                forget: (id) => {
                    forgotten.push(id);
                    known.delete(id);
                },
                // The copy's own idea of a subtree, for the one disappearance that is not a removal:
                // a share withdrawn leaves every row where it was and only stops it being readable.
                descendants: async (id) => [id, ...[...known].filter((child) => child.startsWith(`${id}/`))],
                log,
                sleep: overrides.sleep ?? (async () => {}),
                burstPerSecond: 1000,
                ...(overrides.onProgress && { onProgress: overrides.onProgress }),
                ...(overrides.copied && { copied: overrides.copied }),
                ...(overrides.sharesMoved && { sharesMoved: overrides.sharesMoved })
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
        /*
         * **The projection is held under the URL the shell asks with, and was never asked for under
         * it** (ADR 0132). That pair is the whole of what batching had to preserve: the walk now asks
         * `/api/containers/texts?ids=…` for a hundred at a time and files each answer where the single
         * route would have put it, so the copy is indistinguishable from one filled the slow way.
         */
        expect(it_.asked.some((path) => path.startsWith("/api/containers/texts?ids="))).toBe(true);
        expect(it_.asked).not.toContain("/api/containers/doc/text");
        expect(it_.kept.get("/api/containers/doc/text")?.body.toString()).toContain('"a document"');
        // The rows came out of the listings that named them rather than one request each…
        expect(it_.asked).not.toContain("/api/containers/doc");
        expect(it_.kept.get("/api/containers/doc")?.body.toString()).toContain('"type":"document"');
        // …and the listings themselves are one request for the whole level.
        expect(it_.asked.some((path) => path.startsWith("/api/containers/children?"))).toBe(true);
        expect(it_.kept.get("/api/containers/root/children?limit=200")?.body.toString()).toContain('"id":"doc"');
        // A leaf has no tree document, so it is not among the ids the snapshot batch asks for.
        expect(it_.asked.filter((path) => path.includes("kind=tree")).join()).not.toContain("doc");
        // The blob, under the URL the shell itself builds — `containerId` and all, because the store
        // is keyed by path *and* query and any other URL is a row nothing will ever read.
        expect(it_.asked).toContain("/api/blobs/blob-1/content?containerId=file");
        expect(it_.kept.has("/api/blobs/blob-1/content?containerId=file")).toBe(true);
        /*
         * And what the bytes are a copy *of*, which is a different route and was not walked at all.
         *
         * An attachment card asks this to draw a mirrored file as the container it came from, and
         * `store/offline.ts` has always called it copyable — so with no server every card in a mail
         * answered 503 saying it had not been copied yet, on a machine that had copied the mail, the
         * blob and the container it names. Declared copyable and never written is the one state the
         * table cannot describe; the walk is the half that makes the declaration true.
         */
        expect(it_.asked).toContain("/api/blobs/blob-1/source?containerId=file");
        expect(it_.kept.has("/api/blobs/blob-1/source?containerId=file")).toBe(true);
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

        expect(
            it_.asked.some((path) => path.startsWith("/api/containers/crdt?ids=") && path.endsWith("kind=content"))
        ).toBe(true);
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
    /**
     * **What the shell asks for on every launch, warmed under the URL it asks with** (2026-09-10).
     *
     * These are `copy` and were left to ordinary online traffic, on the reasoning that their URL never
     * varies so a launch stores the identical key. True while the copy is only added to; false the
     * moment it is emptied. Turning the offline setting to Nothing runs `LocalStore.clear()`, a pass
     * then refills containers and nothing else, and a relaunch before the window has been online again
     * has no container types, no instance settings, no layout and no notifications. The one somebody
     * sees is the notification centre, because it is the only one of them with a toast — and it was
     * reported the day after "Nothing, then Everything" had been the advice for an unrelated fault.
     *
     * The `limit` is the assertion that matters. The copy is keyed by `pathname + search`, so warming
     * `/api/notifications` bare, or with a number of this file's own choosing, is a row the centre
     * will never read.
     */
    it("warms the answers the shell asks for on every launch", async () => {
        const it_ = harness();
        const backfill = it_.make();
        backfill.start();
        await settle(backfill);

        expect(it_.asked).toEqual(
            expect.arrayContaining([
                "/api/container-types",
                "/api/instance/settings",
                "/api/view-groups",
                `/api/notifications?limit=${NOTIFICATION_PAGE_SIZE}`,
                "/api/notifications/mutes"
            ])
        );
        // Never `/api/auth/*`: `storeFor` (origin/keeping.ts) refuses to keep one, so asking would be a
        // request per pass for a row that cannot exist.
        expect(it_.asked.filter((path) => path.startsWith("/api/auth/"))).toEqual([]);
    });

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

    it("skips the bodies the copy already holds, and asks for the listings again", async () => {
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
        it_.freshCopy();
        const second = it_.make();
        second.start();
        await settle(second);

        // No body fetched twice: the projections, the blob listings and the blob itself are held and
        // fresh, and re-downloading them is the expensive half of a pass for no new information.
        expect(it_.asked.filter((path) => /\/(text|blobs)$|^\/api\/blobs\//.test(path))).toEqual([]);
        expect(second.progress().skipped).toBeGreaterThan(0);
        // The listings, though, are asked for every time — they are how the walk learns what exists,
        // and a held one is yesterday's answer to that question. See `WalkRequests.listing`.
        expect(it_.asked).toContain("/api/containers/roots");
        expect(it_.asked.some((path) => path.startsWith("/api/containers/children?") && path.includes("root"))).toBe(
            true
        );
        expect(second.progress().containers).toBe(3);
        expect(asked).toBeGreaterThan(0);
    });

    /**
     * The bug reported on 2026-09-01, as a test.
     *
     * A document was made in the browser while the app was closed. The app came back, drew it in the
     * sidebar — the shell was online, so that came from the server — and then: the settings line's
     * item count did not move, and the page opened blank offline while opening perfectly online.
     *
     * The walk was reading the frontier of the tree out of its own copy. A children listing counted
     * as "held and fresh" for twenty-four hours, so a pass in that window never saw the new row, never
     * visited it, and reported `done` with a full bar over a copy that was a day behind.
     */
    it("finds a container created since the last pass", async () => {
        const it_ = harness();
        const rows = server();
        const first = it_.make({ rows });
        first.start();
        await settle(first);

        // Something new appears on the server, under the root, while the copy sits there.
        rows.set("/api/containers/root/children?limit=200", {
            items: [
                { id: "doc", type: "document", hasChildren: false },
                { id: "file", type: "file", hasChildren: false },
                { id: "fresh", type: "document", hasChildren: false }
            ],
            nextCursor: null
        });
        rows.set("/api/containers/fresh/text", { text: "brand new", source: "platform" });
        rows.set("/api/containers/fresh/blobs", []);
        rows.set("/api/containers/fresh/children?limit=200", { items: [], nextCursor: null });
        rows.set("/api/containers/fresh/crdt?kind=content", {
            snapshot: Buffer.from("new").toString("base64"),
            schema: "document@1"
        });

        it_.asked.length = 0;
        it_.freshCopy();
        const second = it_.make({ rows });
        second.start();
        await settle(second);

        expect(second.progress().containers).toBe(4);
        expect(it_.kept.has("/api/containers/fresh")).toBe(true);
        expect(it_.applied.map((e) => `${e.id}:${e.kind}`)).toContain("fresh:content");
    });

    /**
     * The other half of always asking: a pass that cannot ask must still walk.
     *
     * The network can go at any point in a pass that takes minutes, and a listing that is not
     * answered is not evidence that the subtree is gone. Reading the held page keeps the walk
     * complete — this is what makes a stopped pass resumable now that the listings are not skipped.
     */
    it("walks the copy's own listings when the server cannot answer one", async () => {
        const it_ = harness();
        const rows = server();
        const first = it_.make({ rows });
        first.start();
        await settle(first);

        // The root's listing now fails the way an unreachable server fails, mid-pass.
        it_.freshCopy();
        const second = it_.make({ rows, status: (path) => (path.startsWith("/api/containers/children?") ? 500 : 200) });
        second.start();
        await settle(second);

        // Still three: the frontier came out of the copy rather than stopping at the root.
        expect(second.progress().containers).toBe(3);
    });

    /**
     * The arithmetic this was all for (ADR 0132).
     *
     * A hundred and twenty containers under one root. Per-container the walk cost four requests each
     * — a listing, a projection, a blob listing and a snapshot — so a real instance of 58,595 of them
     * was ~235,000 requests for one pass of "Everything", which at the default read budget is nine
     * minutes of sustained four-hundred-a-second against a server somebody else is using.
     *
     * The bound asserted here is deliberately loose, because the claim is not "exactly N" — it is
     * that the cost stopped being **per container**. Two levels at a hundred to a batch is a handful
     * of requests either way; four per container would be over four hundred.
     */
    it("costs a handful of requests for a level, not four per container", async () => {
        const it_ = harness();
        const rows = server();
        const many = Array.from({ length: 120 }, (_, at) => ({
            id: `c${at}`,
            type: "document",
            title: `Note ${at}`,
            hasChildren: false
        }));
        rows.set("/api/containers/root/children?limit=200", { items: many, nextCursor: null });
        for (const child of many) {
            rows.set(`/api/containers/${child.id}/text`, { text: child.title, source: "platform" });
            rows.set(`/api/containers/${child.id}/blobs`, []);
            rows.set(`/api/containers/${child.id}/crdt?kind=content`, { snapshot: "", schema: null });
        }
        const backfill = it_.make({ rows });
        backfill.start();
        await settle(backfill);

        expect(backfill.progress().state).toBe("done");
        expect(backfill.progress().containers).toBe(121);
        // Nothing per container: no id appears in a path of its own.
        expect(it_.asked.filter((path) => /^\/api\/containers\/c\d+\//.test(path))).toEqual([]);
        // Measured at 17 for these 121 containers; four-per-container would be about 485.
        expect(it_.asked.length).toBeLessThan(30);
        // And the copy is still filled per container, which is the half that must not change: the
        // shell asks for one at a time and has never heard of a batch.
        expect(it_.kept.get("/api/containers/c119/text")?.body.toString()).toContain("Note 119");
        expect(it_.kept.has("/api/containers/c119")).toBe(true);
    });

    /**
     * A 404 or a 403 is the server answering, and it is answered honestly.
     *
     * Falling back to the copy for those would keep a deleted or newly-forbidden subtree walkable on
     * this machine for as long as the copy lived, which is the opposite of the fix above.
     */
    it("does not answer a refused listing out of the copy", async () => {
        const it_ = harness();
        const rows = server();
        const first = it_.make({ rows });
        first.start();
        await settle(first);

        it_.freshCopy();
        const second = it_.make({
            rows,
            status: (path) => (path === "/api/containers/root/children?limit=200" ? 404 : 200)
        });
        second.start();
        await settle(second);

        // The root, and nothing under it: the server said that page is gone.
        expect(second.progress().containers).toBe(1);
    });

    /**
     * A listing carries whole container rows, so a rename made elsewhere arrives free — but only if
     * the walk writes it down. It used to skip on "we already have a row for this id", which meant
     * the copy kept the first title it ever saw and offline the sidebar drew it.
     */
    it("rewrites a container's row when the listing says it changed", async () => {
        const it_ = harness();
        const rows = server();
        const first = it_.make({ rows });
        first.start();
        await settle(first);
        expect(it_.kept.get("/api/containers/doc")?.body.toString()).not.toContain("renamed");

        rows.set("/api/containers/root/children?limit=200", {
            items: [
                { id: "doc", type: "document", title: "renamed", hasChildren: false },
                { id: "file", type: "file", hasChildren: false }
            ],
            nextCursor: null
        });
        it_.freshCopy();
        const second = it_.make({ rows });
        second.start();
        await settle(second);

        expect(it_.kept.get("/api/containers/doc")?.body.toString()).toContain("renamed");
    });

    it("waits out a rate limit rather than pushing through it", async () => {
        const it_ = harness();
        const waits: number[] = [];
        let limited = false;
        const backfill = new Backfill({
            ...fetching(async (path) => {
                it_.asked.push(path);
                if (path === "/api/containers/roots" && !limited) {
                    limited = true;
                    return { status: 429, body: Buffer.from(JSON.stringify({ retryAfter: 2 })) };
                }
                return serve(server(), path);
            }),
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
            ...fetching(async (path) => {
                remaining -= 1;
                return { ...serve(rows, path), rate: { limit: 200, remaining, resetSeconds: 45 } };
            }),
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

    /**
     * The walk goes at the rate the server states, which is the whole point of reading the headers.
     *
     * Until 2026-09-01 a constant of fifty a second capped it below any budget an operator could set,
     * so `API_READ_RATE_LIMIT` was a knob that did nothing to the copy — the documented "as fast as
     * the server says it may go" was a claim rather than a description. A generous instance must
     * produce short gaps and a conservative one long ones, from the same code.
     */
    it("paces itself at the rate the server's own limit implies", async () => {
        const gaps: number[] = [];
        const walkAgainst = async (limit: number): Promise<void> => {
            const rows = server();
            const backfill = new Backfill({
                ...fetching(async (path) => {
                    const value = rows.get(path);
                    return {
                        status: 200,
                        body: Buffer.from(
                            value === undefined ? "{}" : typeof value === "string" ? value : JSON.stringify(value)
                        ),
                        // Never near the reserve, so the only thing shaping the pace is the gap.
                        rate: { limit, remaining: limit, resetSeconds: 60 }
                    };
                }),
                held: () => undefined,
                keep: () => {},
                store: { meta: () => undefined, setMeta: () => {} },
                log,
                sleep: async (ms) => void gaps.push(ms),
                // What it would use if the server said nothing. The server says something here, so a
                // budget above this has to beat it.
                burstPerSecond: 50
            });
            backfill.start();
            await settle(backfill);
        };

        await walkAgainst(30_000);
        // 30,000 a minute is 500 a second, which is a 2 ms gap — not the 20 ms the constant implies.
        const generous = Math.max(...gaps);
        expect(generous).toBeLessThanOrEqual(2);

        gaps.length = 0;
        await walkAgainst(600);
        // An operator who keeps the old number gets the old speed: 600 a minute is ten a second.
        expect(Math.max(...gaps)).toBeGreaterThan(50);
    });

    /**
     * A header is a claim, and the walk does not follow one off a cliff.
     *
     * A proxy that rewrites these, or a deployment whose window is not the minute this assumes, must
     * cost a burst rather than an outage on somebody's instance.
     *
     * Written as a comparison rather than as an absolute, because the absolute is not stable: `pace`
     * sleeps for what is *left* of the gap, so a request that took a millisecond on its own leaves a
     * one-millisecond sleep and the exact numbers wobble. What does not wobble is that a limit far
     * above the ceiling paces exactly like a limit at it — which is the clamp — where without the
     * clamp the enormous one would ask for no gap at all.
     */
    it("will not exceed its own ceiling however large the server's limit is", async () => {
        const longest = async (limit: number): Promise<number> => {
            const gaps: number[] = [];
            const rows = server();
            const backfill = new Backfill({
                ...fetching(async (path) => {
                    const value = rows.get(path);
                    return {
                        status: 200,
                        body: Buffer.from(
                            value === undefined ? "{}" : typeof value === "string" ? value : JSON.stringify(value)
                        ),
                        rate: { limit, remaining: limit, resetSeconds: 60 }
                    };
                }),
                held: () => undefined,
                keep: () => {},
                store: { meta: () => undefined, setMeta: () => {} },
                log,
                sleep: async (ms) => void gaps.push(ms),
                burstPerSecond: 50
            });
            backfill.start();
            await settle(backfill);
            expect(backfill.progress().state).toBe("done");
            return Math.max(0, ...gaps);
        };

        // 30,000 a minute is 500 a second, which is the ceiling: a 2 ms gap.
        expect(await longest(30_000)).toBe(2);
        // A hundred million a minute would be 1.6 million a second. It is paced identically, because
        // the ceiling — not the header — is what decides once the header is past it.
        expect(await longest(100_000_000)).toBe(2);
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
            ...fetching(async () => undefined),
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

/**
 * The clock, and the two things it is for (ADR 0103).
 *
 * The walk used to ask the server for a snapshot of **every** container's document on every pass —
 * measured on the development instance, about eighty thousand requests to reach the 563 containers
 * that have a document at all, each answered by loading a Loro document and exporting it. These are
 * the tests for not doing that, and for the one thing a change feed can never do.
 */
describe("the local copy's clock", () => {
    it("stores the watermark the server reported before the walk, not after it", async () => {
        const it_ = harness();
        const backfill = it_.make();
        backfill.start();
        await settle(backfill);

        expect(it_.meta.get(watermarkKey)).toBe("900");
        // And what was shared at the time, so the next pass does not read every share as new.
        expect(it_.meta.get(sharesKey)).toBe("[]");
    });

    it("does not ask for a document the peer already holds", async () => {
        const it_ = harness();
        it_.peerHolds.add("doc|content");
        const backfill = it_.make();
        backfill.start();
        await settle(backfill);

        expect(it_.asked).not.toContain("/api/containers/doc/crdt?kind=content");
        // And still asks for the one it does not have, which is what makes a first copy work.
        expect(
            it_.asked.some((path) => path.startsWith("/api/containers/crdt?ids=") && path.endsWith("kind=tree"))
        ).toBe(true);
    });

    /**
     * The whole point: a second launch on a quiet day. One request for the feed, and the walk of the
     * tree does not happen at all.
     */
    it("reads the feed instead of walking when nothing has changed", async () => {
        const it_ = harness();
        it_.meta.set(watermarkKey, "900");
        it_.meta.set(walkKey, String(walkVersion));
        const rows = server();
        rows.set("/api/containers/changes?limit=500&since=900", {
            rows: [],
            documents: [],
            removed: [],
            watermark: 900,
            now: 900,
            complete: true
        });

        const backfill = it_.make({ rows });
        backfill.start();
        await settle(backfill);

        /*
         * A quiet day: the registry, the five answers the shell asks for on every launch, the feed,
         * and the one question no feed can answer — what is shared with me now, against what was
         * shared last time (ADR 0103).
         *
         * The five are conditional and this store is empty, which is the state that matters: a
         * relaunch after the copy was emptied takes *this* path, not the first-copy one, so a walk
         * that warmed them only on a full pass would leave the shell without them exactly when it has
         * none. Once they are held and fresh, `fetch` skips them and the quiet day is three requests
         * again.
         */
        expect(it_.asked).toEqual([
            "/api/plugins/runtime",
            "/api/container-types",
            "/api/instance/settings",
            "/api/view-groups",
            `/api/notifications?limit=${NOTIFICATION_PAGE_SIZE}`,
            "/api/notifications/mutes",
            "/api/containers/changes?limit=500&since=900",
            "/api/containers/shares"
        ]);
        expect(it_.asked).not.toContain("/api/containers/roots");
    });

    it("refreshes only what the feed names", async () => {
        const it_ = harness();
        it_.meta.set(watermarkKey, "900");
        it_.meta.set(walkKey, String(walkVersion));
        const rows = server();
        rows.set("/api/containers/changes?limit=500&since=900", {
            // The feed carries the whole container now (ADR 0103), which is what lets the walk file
            // the row without asking for it back.
            rows: [
                {
                    container: { id: "doc", type: "document", title: "A document", parentId: "root", deletedAt: null },
                    rev: 950
                }
            ],
            documents: [{ containerId: "doc", kind: "content" }],
            removed: [],
            watermark: 950,
            now: 950,
            complete: true
        });

        const backfill = it_.make({ rows });
        backfill.start();
        await settle(backfill);

        expect(it_.asked.some((path) => path.startsWith("/api/containers/children?") && path.includes("root"))).toBe(
            true
        );
        expect(
            it_.asked.some((path) => path.startsWith("/api/containers/crdt?ids=") && path.endsWith("kind=content"))
        ).toBe(true);
        // The container that did not change is not visited at all.
        expect(it_.asked).not.toContain("/api/containers/file/text");
        expect(it_.meta.get(watermarkKey)).toBe("950");
    });

    /**
     * **A row that no listing covers** (ADR 0103).
     *
     * The rest of a catch-up's rows arrive twice over: the feed carries them, and re-listing the
     * parent they hang under carries them again, so it is hard to tell whether the feed's copy was
     * used. A **root** has no parent and therefore no listing — before the feed carried rows, a root
     * renamed on another machine was simply not refreshed by a catch-up at all, because the only thing
     * that ever fetched one was the first walk.
     */
    /**
     * **A catch-up says it is moving while it moves** (2026-09-16). Its counts were set once, at the
     * end, so a launch after a busy day sat on "starting…" — nothing discovered, nothing copied — for
     * the whole of what could be many pages of work.
     */
    it("counts a catch-up's rows while it is still running", async () => {
        const it_ = harness();
        it_.meta.set(watermarkKey, "900");
        it_.meta.set(walkKey, String(walkVersion));
        const rows = server();
        rows.set("/api/containers/changes?limit=500&since=900", {
            rows: [{ container: { id: "root", type: "directory", title: "Renamed", parentId: null }, rev: 950 }],
            documents: [],
            removed: [],
            watermark: 950,
            now: 950,
            complete: true
        });
        const seen: BackfillProgress[] = [];
        const backfill = it_.make({ rows, onProgress: (progress) => seen.push({ ...progress }) });
        backfill.start();
        await settle(backfill);

        expect(
            seen.some(
                (one) =>
                    one.state === "running" && one.phase === "changes" && one.discovered === 1 && one.containers === 0
            )
        ).toBe(true);
        expect(backfill.progress()).toMatchObject({ state: "done", containers: 1, discovered: 1 });
    });

    it("files a renamed root from the feed, which no listing would have carried", async () => {
        const it_ = harness();
        it_.meta.set(watermarkKey, "900");
        it_.meta.set(walkKey, String(walkVersion));
        const rows = server();
        rows.set("/api/containers/changes?limit=500&since=900", {
            rows: [
                {
                    container: { id: "root", type: "directory", title: "Renamed elsewhere", parentId: null },
                    rev: 950
                }
            ],
            documents: [],
            removed: [],
            watermark: 950,
            now: 950,
            complete: true
        });

        const backfill = it_.make({ rows });
        backfill.start();
        await settle(backfill);

        expect(it_.asked).not.toContain("/api/containers/root");
        expect(it_.asked).not.toContain("/api/containers/roots");
        expect(it_.kept.get("/api/containers/root")?.body.toString()).toContain("Renamed elsewhere");
    });

    it("drops a container the feed says has gone to the trash", async () => {
        const it_ = harness();
        it_.meta.set(watermarkKey, "900");
        it_.meta.set(walkKey, String(walkVersion));
        it_.known.add("doc");
        const rows = server();
        rows.set("/api/containers/changes?limit=500&since=900", {
            rows: [
                {
                    container: {
                        id: "doc",
                        type: "document",
                        title: "A document",
                        parentId: "root",
                        deletedAt: new Date().toISOString()
                    },
                    rev: 950
                }
            ],
            documents: [],
            removed: [],
            watermark: 950,
            now: 950,
            complete: true
        });

        const backfill = it_.make({ rows });
        backfill.start();
        await settle(backfill);

        expect(it_.forgotten).toContain("doc");
    });

    /**
     * The feed is asked of the **server**, never of the copy.
     *
     * `fetch` answers out of the copy for anything held and less than a day old, and the feed's URL is
     * stable while nothing changes — so going through it would have meant reading yesterday's "nothing
     * has changed" off disk on precisely the launch where that needs checking. Pinned by asking twice
     * and requiring two requests.
     */
    it("asks the server for the feed every time, never the copy", async () => {
        const it_ = harness();
        it_.meta.set(watermarkKey, "900");
        it_.meta.set(walkKey, String(walkVersion));
        const rows = server();
        rows.set("/api/containers/changes?limit=500&since=900", {
            rows: [],
            documents: [],
            removed: [],
            watermark: 900,
            now: 900,
            complete: true
        });

        const first = it_.make({ rows });
        first.start();
        await settle(first);
        const second = it_.make({ rows });
        second.start();
        await settle(second);

        const asks = it_.asked.filter((path) => path.startsWith("/api/containers/changes"));
        expect(asks).toHaveLength(2);
        // And the answer is not left in the copy for anything else to read either.
        expect(it_.kept.has("/api/containers/changes?limit=500&since=900")).toBe(false);
    });

    /**
     * **Pages, rather than falling back to a walk** (ADR 0103).
     *
     * This test used to assert the opposite, and asserting the opposite is what made the copy O(n): a
     * machine that had been off long enough for five hundred things to change re-listed the entire
     * instance to catch up on them. Paging costs one request per five hundred changes and leaves a
     * real watermark behind after each.
     */
    it("pages the feed instead of walking when one answer is not enough", async () => {
        const it_ = harness();
        it_.meta.set(watermarkKey, "900");
        it_.meta.set(walkKey, String(walkVersion));
        const rows = server();
        rows.set("/api/containers/changes?limit=500&since=900", {
            rows: [],
            documents: [],
            removed: ["first"],
            watermark: 920,
            now: 999,
            complete: false
        });
        rows.set("/api/containers/changes?limit=500&since=920", {
            rows: [],
            documents: [],
            removed: ["second"],
            watermark: 999,
            now: 999,
            complete: true
        });

        const backfill = it_.make({ rows });
        backfill.start();
        await settle(backfill);

        expect(it_.asked).not.toContain("/api/containers/roots");
        expect(it_.asked).toContain("/api/containers/changes?limit=500&since=920");
        expect(it_.forgotten).toEqual(["first", "second"]);
        expect(it_.meta.get(watermarkKey)).toBe("999");
    });

    /**
     * **The windows hear what a catch-up brought** (2026-12-14). The walk wrote rows into the copy and
     * told nobody, so with the socket down and HTTP up an open room or mailbox stayed as it was until
     * the socket came back. Each page is handed on once it is in the copy — rows, removals and where
     * it got to — and a first copy is not, because nothing was drawn before it.
     */
    it("hands each page of the feed on once it is in the copy, and nothing of a first copy", async () => {
        const it_ = harness();
        it_.meta.set(watermarkKey, "900");
        it_.meta.set(walkKey, String(walkVersion));
        const rows = server();
        const renamed = { id: "root", type: "directory", title: "Renamed", parentId: null };
        rows.set("/api/containers/changes?limit=500&since=900", {
            rows: [{ container: renamed, rev: 910 }],
            documents: [],
            removed: ["first"],
            watermark: 920,
            now: 999,
            complete: false
        });
        rows.set("/api/containers/changes?limit=500&since=920", {
            rows: [],
            documents: [],
            removed: ["second"],
            watermark: 999,
            now: 999,
            complete: true
        });
        const pages: { rows: unknown[]; removed: string[]; watermark: number; held: boolean }[] = [];
        const backfill = it_.make({
            rows,
            copied: (page) => pages.push({ ...page, held: it_.kept.has("/api/containers/root") })
        });
        backfill.start();
        await settle(backfill);

        expect(pages).toEqual([
            { rows: [renamed], removed: ["first"], watermark: 920, held: true },
            { rows: [], removed: ["second"], watermark: 999, held: true }
        ]);

        const first = harness();
        const firstPages: unknown[] = [];
        const walk = first.make({ copied: (page) => firstPages.push(page) });
        walk.start();
        await settle(walk);
        expect(firstPages).toEqual([]);
    });

    /** And it stops rather than looping for ever against a server that never says it is done. */
    it("leaves the rest for the next pass rather than paging without end", async () => {
        const it_ = harness();
        it_.meta.set(watermarkKey, "900");
        it_.meta.set(walkKey, String(walkVersion));
        const rows = server();
        // Always more, and the watermark always moves: the shape of a copy a month behind.
        const feed = {
            get(path: string) {
                const at = /since=(\d+)/.exec(path)?.[1];
                if (at === undefined) {
                    return rows.get(path);
                }
                return { rows: [], documents: [], removed: [], watermark: Number(at) + 10, now: 1e9, complete: false };
            },
            set: rows.set.bind(rows),
            has: (path: string) => path.startsWith("/api/containers/changes") || rows.has(path)
        } as unknown as typeof rows;

        const backfill = it_.make({ rows: feed });
        backfill.start();
        await settle(backfill);

        const asks = it_.asked.filter((path) => path.startsWith("/api/containers/changes"));
        expect(asks).toHaveLength(100);
        // A hundred pages further on, not back at the beginning.
        expect(it_.meta.get(watermarkKey)).toBe("1900");
    });

    /**
     * **The thing a feed could not do, and now can** (ADR 0103).
     *
     * A container deleted outright is not there to carry a `rev`, so for one release the only way to
     * find it was to notice that the copy held a row the server no longer listed — a diff against a
     * listing of the whole instance, every day, for ever. The server now writes a tombstone in the
     * transaction that destroys the row, and the copy is simply told.
     */
    it("drops what the feed says was destroyed", async () => {
        const it_ = harness();
        it_.meta.set(watermarkKey, "900");
        it_.meta.set(walkKey, String(walkVersion));
        const rows = server();
        rows.set("/api/containers/changes?limit=500&since=900", {
            rows: [],
            documents: [],
            removed: ["vanished"],
            watermark: 950,
            now: 950,
            complete: true
        });

        const backfill = it_.make({ rows });
        backfill.start();
        await settle(backfill);

        expect(it_.forgotten).toEqual(["vanished"]);
        expect(it_.asked).not.toContain("/api/containers/roots");
    });

    /**
     * **A share that was withdrawn**, which is the one disappearance no feed can report (ADR 0103).
     *
     * Nothing was destroyed: every row is still in the sharer's tree, exactly as it was, so there is
     * no tombstone and no `rev` that moved. All that changed is that this account may no longer read
     * it — and the only party in a position to notice is this one, by asking what it may read now.
     */
    it("drops a subtree that is no longer shared with this account", async () => {
        const it_ = harness();
        it_.meta.set(watermarkKey, "900");
        it_.meta.set(walkKey, String(walkVersion));
        it_.meta.set(sharesKey, JSON.stringify(["theirs"]));
        it_.known.add("theirs");
        it_.known.add("theirs/inside");
        const rows = server();
        rows.set("/api/containers/changes?limit=500&since=900", {
            rows: [],
            documents: [],
            removed: [],
            watermark: 900,
            now: 900,
            complete: true
        });
        // The share is simply not in the answer any more.
        rows.set("/api/containers/shares", { byMe: [], withMe: [], users: [] });

        const backfill = it_.make({ rows });
        backfill.start();
        await settle(backfill);

        // The whole subtree, not only the root that was named.
        expect(it_.forgotten).toEqual(["theirs", "theirs/inside"]);
        expect(it_.meta.get(sharesKey)).toBe("[]");
    });

    /**
     * The same diff, off a reconnect rather than off a pass (ADR 0103).
     *
     * The pass runs in "Everything" and at most every six hours; a revoke made while this machine was
     * closed should not wait that long on a copy that keeps rows in any mode. So a welcome runs the
     * diff on its own — forgetting what is no longer shared, and deliberately **not** walking what has
     * newly been shared, which is the pass's work and is left for it to find.
     */
    it("reconciles shares on a reconnect, without walking anything", async () => {
        const it_ = harness();
        it_.meta.set(watermarkKey, "900");
        it_.meta.set(walkKey, String(walkVersion));
        it_.meta.set(sharesKey, JSON.stringify(["theirs"]));
        it_.known.add("theirs");
        it_.known.add("theirs/inside");
        const rows = server();
        rows.set("/api/containers/shares", {
            byMe: [],
            // One share gone, one that has appeared since.
            withMe: [{ id: "another", type: "directory", hasChildren: true }],
            users: []
        });

        const pages: unknown[] = [];
        const moved: (readonly string[])[] = [];
        const backfill = it_.make({
            rows,
            copied: (page) => pages.push(page),
            sharesMoved: (forgotten) => moved.push(forgotten)
        });
        await backfill.reconcileSharesNow();

        expect(it_.forgotten).toEqual(["theirs", "theirs/inside"]);
        // The windows are told what was forgotten, and that the Shared section moved — but are handed
        // no row of the new share, which this copy did not take (2026-12-14).
        expect(moved).toEqual([["theirs", "theirs/inside"]]);
        expect(pages).toEqual([]);
        // Nothing was walked: no listing of the share that appeared, and no progress claimed for it.
        expect(it_.asked).toEqual(["/api/containers/shares"]);
        // And it is not recorded, so the next "Everything" pass still sees it as newly shared.
        expect(it_.meta.get(sharesKey)).toBe("[]");
    });

    it("leaves the reconnect's diff alone when the server does not answer it", async () => {
        const it_ = harness();
        it_.meta.set(sharesKey, JSON.stringify(["theirs"]));
        it_.known.add("theirs");
        const backfill = it_.make({ status: () => 503 });
        await backfill.reconcileSharesNow();

        // A share list that did not come back is not a share list that is empty.
        expect(it_.forgotten).toEqual([]);
        expect(it_.meta.get(sharesKey)).toBe(JSON.stringify(["theirs"]));
    });

    /**
     * And the other direction: a subtree that has just become readable is walked.
     *
     * No feed page can carry it. The rows were changed while this account could not read them, so the
     * feed filtered them out at the time and will never mention them again — a share is the one thing
     * that makes old rows newly relevant, and the only answer to that is to go and fetch them.
     */
    it("walks a subtree that has just been shared with this account", async () => {
        const it_ = harness();
        it_.meta.set(watermarkKey, "900");
        it_.meta.set(walkKey, String(walkVersion));
        it_.meta.set(sharesKey, "[]");
        const rows = server();
        rows.set("/api/containers/changes?limit=500&since=900", {
            rows: [],
            documents: [],
            removed: [],
            watermark: 900,
            now: 900,
            complete: true
        });
        rows.set("/api/containers/shares", {
            byMe: [],
            withMe: [{ id: "theirs", type: "directory", hasChildren: true }],
            users: []
        });
        rows.set("/api/containers/theirs/children?limit=200", {
            items: [{ id: "inside", type: "document", hasChildren: false }],
            nextCursor: null
        });
        rows.set("/api/containers/theirs/text", { text: "shared", source: "platform" });
        rows.set("/api/containers/theirs/blobs", []);
        rows.set("/api/containers/theirs/crdt?kind=tree", { snapshot: "", schema: null });
        rows.set("/api/containers/inside/children?limit=200", { items: [], nextCursor: null });
        rows.set("/api/containers/inside/text", { text: "inside", source: "platform" });
        rows.set("/api/containers/inside/blobs", []);
        rows.set("/api/containers/inside/crdt?kind=content", { snapshot: "", schema: null });

        const pages: { rows: unknown[]; held: boolean }[] = [];
        const moved: (readonly string[])[] = [];
        const backfill = it_.make({
            rows,
            // The feed's own page is empty here; the relay drops those (`WindowFeed.walked`).
            copied: (page) =>
                page.rows.length > 0 && pages.push({ rows: page.rows, held: it_.kept.has("/api/containers/inside") }),
            sharesMoved: (forgotten) => moved.push(forgotten)
        });
        backfill.start();
        await settle(backfill);

        // The windows are told (2026-12-14): the shared row, as a page of the walk is, once what is
        // under it is in the copy — and that the Shared section moved.
        expect(pages).toEqual([{ rows: [{ id: "theirs", type: "directory", hasChildren: true }], held: true }]);
        expect(moved).toEqual([[]]);
        // Down into it, not just the row it was named by — and still no walk of this account's tree.
        expect(it_.kept.has("/api/containers/inside")).toBe(true);
        expect(it_.asked.some((path) => path.startsWith("/api/containers/children?") && path.includes("theirs"))).toBe(
            true
        );
        expect(it_.asked).not.toContain("/api/containers/roots");
        expect(it_.meta.get(sharesKey)).toBe(JSON.stringify(["theirs"]));
    });

    /**
     * A watermark is a claim about a walk, and a walk that swept badly leaves junk no later pass will
     * ever look for again — because no later pass enumerates anything.
     *
     * Measured on 2026-09-06: a copy 226 MB against 46 MB of its account's actual content. Reading an
     * older walk's watermark as absent is what stops that surviving the upgrade for ever.
     */
    it("copies again from the top when the watermark predates this walk", async () => {
        const it_ = harness();
        it_.meta.set(watermarkKey, "900");
        it_.meta.set(walkKey, String(walkVersion - 1));

        const backfill = it_.make();
        backfill.start();
        await settle(backfill);

        expect(it_.asked).toContain("/api/containers/roots");
        expect(it_.asked).not.toContain("/api/containers/changes?limit=500&since=900");
    });

    /**
     * A stopped pass writes no watermark, so the next one starts where this one did.
     *
     * The old version of this test guarded a sweep — "the server did not name it" means nothing in a
     * pass that stopped half way. There is no sweep now, and the invariant that replaced it is the one
     * worth pinning: an interrupted first copy must not leave behind a watermark claiming it finished,
     * or every later pass reads the feed over a copy that holds a fraction of the instance.
     */
    /**
     * **A request that gets no answer is asked again, not the end of the pass** (2026-09-16).
     *
     * A timeout threw straight out of the pass, which reported `failed` and threw away every body in
     * flight — and on a first copy, the pager with them, so the next pass started again from page one.
     * Reported as "fetching the initial set of containers ran into a timeout several times".
     */
    it("asks again when a request gets no answer, and finishes", async () => {
        const it_ = harness();
        const waits: number[] = [];
        let refusals = 2;
        const backfill = it_.make({
            unanswered: (path) => path.startsWith("/api/containers/texts") && refusals-- > 0,
            sleep: async (ms) => void waits.push(ms)
        });
        backfill.start();
        await settle(backfill);

        expect(backfill.progress().state).toBe("done");
        expect(waits).toEqual(expect.arrayContaining([2_000, 10_000]));
        expect(it_.meta.get(watermarkKey)).toBeDefined();
    });

    it("stands down rather than failing when the server keeps not answering", async () => {
        const it_ = harness();
        const backfill = it_.make({ unanswered: (path) => path.startsWith("/api/containers/texts") });
        backfill.start();
        await settle(backfill);

        expect(backfill.progress().state).toBe("idle");
        expect(backfill.progress().message).toMatch(/did not answer in time/);
        // Nothing claimed: the next pass has to come back for what this one could not get.
        expect(it_.meta.get(watermarkKey)).toBeUndefined();
    });

    it("claims no watermark from a pass that was stopped early", async () => {
        const it_ = harness();
        const backfill = it_.make();
        backfill.start();
        backfill.stop();
        await settle(backfill);

        expect(it_.forgotten).toEqual([]);
        expect(it_.meta.get(watermarkKey)).toBeUndefined();
        expect(it_.meta.get(sharesKey)).toBeUndefined();
    });
});

/**
 * What a pass says while it runs, which is not the same as what it copied.
 *
 * The numbers were always there and they answer "how much"; nothing answered "of what" or "which
 * kind of pass is this". A first copy walks an instance and takes as long as that takes, and every
 * pass after it reads a feed and is over in a second (ADR 0103) — both reported `running` with
 * containers ticking up, so "it has been going for ten minutes" had no answer on screen.
 */
describe("what a pass says while it runs", () => {
    it("names the container it is copying, and the kind of pass it is", async () => {
        const it_ = harness();
        const seen: BackfillProgress[] = [];
        const backfill = it_.make({ onProgress: (progress) => seen.push({ ...progress }) });
        backfill.start();
        await settle(backfill);

        // A copy that holds no watermark walks, and says so rather than looking like a stalled feed.
        expect(seen.some((one) => one.phase === "walking")).toBe(true);
        // And it named what it was on. The fixture's root is titled, so a title reached the panel.
        const titles = seen.flatMap((one) => (one.current?.title ? [one.current.title] : []));
        expect(titles.length).toBeGreaterThan(0);
    });

    it("stops naming one when the pass is over", async () => {
        const it_ = harness();
        const backfill = it_.make();
        backfill.start();
        await settle(backfill);

        // A finished pass is not "on" anything, and a line still naming the last container would
        // read as one that is stuck on it.
        expect(backfill.progress().state).toBe("done");
        expect(backfill.progress().current).toBeUndefined();
        expect(backfill.progress().phase).toBeUndefined();
    });

    it("says it is reading the change feed on a pass that has a watermark", async () => {
        const it_ = harness();
        const first = it_.make();
        first.start();
        await settle(first);

        const seen: BackfillProgress[] = [];
        const second = it_.make({ onProgress: (progress) => seen.push({ ...progress }) });
        second.start();
        await settle(second);

        expect(seen.some((one) => one.phase === "changes")).toBe(true);
        expect(seen.some((one) => one.phase === "walking")).toBe(false);
    });
});

/**
 * A first copy asked of the ACL rather than discovered by descending (ADR 0103).
 *
 * The fake server above answers `{}` for anything it does not know, which is what an instance
 * without this route does with a 404 body — so every other test in this file exercises the fallback,
 * and these two exercise the route.
 */
describe("the first copy", () => {
    const rows = [
        { id: "root", type: "directory", title: "Home", hasChildren: true },
        { id: "doc", type: "document", title: "A document", hasChildren: false },
        { id: "file", type: "file", title: "A file", hasChildren: false }
    ];

    /** The fixture's server, plus the one route, so the difference is the only variable. */
    function withFirstCopy(): Map<string, unknown> {
        const map = server();
        map.set("/api/containers/all?limit=1000", { rows, nextCursor: null, now: 900 });
        return map;
    }

    /**
     * The denominator (2026-09-09). Everything this pass reports is otherwise a count of what has
     * already happened — `containers` and `discovered` are the *same number* on a first copy — so a
     * bar built from them read `N of N` from the first page while it was still fetching. The server
     * has the real total in hand on every page (`readableSet` is materialised to slice one out of
     * it); this is that number arriving.
     */
    it("reports the server's total as the denominator", async () => {
        const map = server();
        map.set("/api/containers/all?limit=1000", { rows, nextCursor: null, now: 900, total: 40_000 });
        const backfill = new Backfill({
            ...fetching(async (path) => {
                const value = map.get(path);
                return { status: 200, body: Buffer.from(value === undefined ? "{}" : JSON.stringify(value)) };
            }),
            held: () => undefined,
            keep: () => {},
            levelsKnown: async () => {},
            store: { meta: () => undefined, setMeta: () => {} },
            log
        });
        backfill.start();
        await settle(backfill);

        expect(backfill.progress().total).toBe(40_000);
        // And it stays distinct from the two counts, which agree with each other and say nothing
        // about what is left.
        expect(backfill.progress().containers).toBe(rows.length);
    });

    /**
     * **The numerator counts finished containers, in both paths.**
     *
     * This one used to set it to the number of *rows* fetched, which reaches the full count in eleven
     * requests and then stands still for the whole of the bodies — the text projections, the
     * documents and every byte of every file, which is where a first copy spends its minutes. So the
     * panel read `10111 of 10111` throughout the part somebody is actually waiting on.
     */
    it("counts containers it has finished with, not rows it has fetched", async () => {
        const map = server();
        map.set("/api/containers/all?limit=1000", { rows, nextCursor: null, now: 900, total: 3 });
        const seen: { phase?: string; containers: number }[] = [];
        const backfill = new Backfill({
            ...fetching(async (path) => {
                // Sampled while the bodies are being fetched, which is the window that reported
                // nothing at all before.
                const at = backfill.progress();
                if (at.phase === "bodies") {
                    seen.push({ phase: at.phase, containers: at.containers });
                }
                const value = map.get(path);
                return { status: 200, body: Buffer.from(value === undefined ? "{}" : JSON.stringify(value)) };
            }),
            held: () => undefined,
            keep: () => {},
            levelsKnown: async () => {},
            store: { meta: () => undefined, setMeta: () => {} },
            log
        });
        backfill.start();
        await settle(backfill);

        // It reached the bodies, and while it was there the count had not already run to the end.
        expect(seen.length).toBeGreaterThan(0);
        expect(seen[0]!.containers).toBeLessThan(rows.length);
        // And it finishes on the whole set.
        expect(backfill.progress().containers).toBe(rows.length);
        expect(backfill.progress().total).toBe(3);
    });

    /**
     * **The listing and the bodies run together** (2026-09-09).
     *
     * They used to be two halves in sequence — page the whole readable set into an array, then fetch
     * the bodies for it — and the join between them was what somebody watching reported: "the
     * containers for a while did show no progress". The first half copies nothing, so the bar sat at
     * zero for as long as the paging took, which on the instance this was reported from is a second
     * and on the hundred thousand containers it has to scale to is a minute and a half.
     *
     * Written as a **gate rather than an order**: the second page is not answered until a body from
     * the first has been asked for. A pass that lists everything before it copies anything can never
     * open that gate and `settle` fails it, which is the shape of assertion that cannot pass by
     * accident of scheduling.
     */
    it("copies a page's bodies while the next page is still being listed", async () => {
        const map = server();
        map.set("/api/containers/all?limit=1000", { rows: rows.slice(0, 1), nextCursor: "root", now: 900, total: 3 });
        map.set("/api/containers/all?after=root&limit=1000", { rows: rows.slice(1), nextCursor: null, now: 900 });
        let copying = (): void => {};
        const bodyAsked = new Promise<void>((resolve) => (copying = resolve));
        const backfill = new Backfill({
            ...fetching(async (path) => {
                if (path.startsWith("/api/containers/texts?")) {
                    copying();
                }
                if (path.startsWith("/api/containers/all?") && path.includes("after=")) {
                    await bodyAsked;
                }
                const value = map.get(path);
                return { status: 200, body: Buffer.from(value === undefined ? "{}" : JSON.stringify(value)) };
            }),
            held: () => undefined,
            keep: () => {},
            levelsKnown: async () => {},
            store: { meta: () => undefined, setMeta: () => {} },
            log
        });
        backfill.start();
        await settle(backfill);

        expect(backfill.progress().state).toBe("done");
        expect(backfill.progress().containers).toBe(rows.length);
    });

    /**
     * **One denominator for the whole copy.**
     *
     * The server derives it per page from a set it holds for five minutes, so a copy that outlives
     * that cache is answered from a freshly derived one — and a bar whose total changed underneath it
     * would move backwards for reasons nobody watching could see. The first page's is the size of the
     * job as it was understood when the copy began, which is what somebody watching a bar is told.
     */
    it("keeps the total the first page gave it", async () => {
        const map = server();
        map.set("/api/containers/all?limit=1000", { rows: rows.slice(0, 1), nextCursor: "root", now: 900, total: 3 });
        map.set("/api/containers/all?after=root&limit=1000", {
            rows: rows.slice(1),
            nextCursor: null,
            now: 900,
            total: 900
        });
        const backfill = new Backfill({
            ...fetching(async (path) => {
                const value = map.get(path);
                return { status: 200, body: Buffer.from(value === undefined ? "{}" : JSON.stringify(value)) };
            }),
            held: () => undefined,
            keep: () => {},
            levelsKnown: async () => {},
            store: { meta: () => undefined, setMeta: () => {} },
            log
        });
        backfill.start();
        await settle(backfill);

        expect(backfill.progress().total).toBe(3);
    });

    /** A server too old to send one leaves it absent — which must not read as a total of zero. */
    it("leaves the total absent when the server does not send one", async () => {
        const map = withFirstCopy();
        const backfill = new Backfill({
            ...fetching(async (path) => {
                const value = map.get(path);
                return { status: 200, body: Buffer.from(value === undefined ? "{}" : JSON.stringify(value)) };
            }),
            held: () => undefined,
            keep: () => {},
            levelsKnown: async () => {},
            store: { meta: () => undefined, setMeta: () => {} },
            log
        });
        backfill.start();
        await settle(backfill);

        expect(backfill.progress().total).toBeUndefined();
    });

    it("takes the whole readable set without listing a single level", async () => {
        const asked: string[] = [];
        const map = withFirstCopy();
        const known: string[] = [];
        const backfill = new Backfill({
            ...fetching(async (path) => {
                asked.push(path);
                const value = map.get(path);
                return {
                    status: 200,
                    body: Buffer.from(value === undefined ? "{}" : JSON.stringify(value))
                };
            }),
            held: () => undefined,
            keep: () => {},
            levelsKnown: async (ids) => void known.push(...ids),
            store: { meta: () => undefined, setMeta: () => {} },
            log
        });
        backfill.start();
        await settle(backfill);

        expect(backfill.progress().state).toBe("done");
        // The point of the route: discovery costs one request rather than one per level, and no
        // children listing is fetched at all.
        expect(asked.filter((path) => path.includes("/children"))).toEqual([]);
        expect(asked).toContain("/api/containers/all?limit=1000");
        // The bodies are still fetched, in the batches ADR 0132 introduced.
        expect(asked.some((path) => path.startsWith("/api/containers/texts?"))).toBe(true);
        // And every level is declared known, which is what lets the model answer a listing offline
        // for rows that arrived from no listing (ADR 0135).
        expect([...known].sort()).toEqual(["doc", "file", "root"]);
    });

    it("does not claim the levels are known when the copy was cut short", async () => {
        const known: string[] = [];
        const map = withFirstCopy();
        // Two pages, and the second never comes: a server that stops answering half way through.
        map.set("/api/containers/all?limit=1000", { rows: rows.slice(0, 1), nextCursor: "root", now: 900 });
        const stored = new Map<string, string>();
        const backfill = new Backfill({
            ...fetching(async (path) => {
                const value = map.get(path);
                if (path.startsWith("/api/containers/all?") && path.includes("after=")) {
                    return undefined;
                }
                return {
                    status: 200,
                    body: Buffer.from(value === undefined ? "{}" : JSON.stringify(value))
                };
            }),
            held: () => undefined,
            keep: () => {},
            levelsKnown: async (ids) => void known.push(...ids),
            store: { meta: (key) => stored.get(key), setMeta: (key, value) => void stored.set(key, value) },
            log
        });
        backfill.start();
        await settle(backfill);

        // A partial copy claiming its levels are complete is the lie `database.ts` describes under
        // `listed`: it would answer a half-copied folder as a folder somebody emptied.
        expect(known).toEqual([]);
        // And it claims no watermark either, which is the same rule about the other half: a
        // watermark says "everything below this is already here", and it is not.
        expect(stored.get(watermarkKey)).toBeUndefined();
    });
});
