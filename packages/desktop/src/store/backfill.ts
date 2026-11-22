import { CONTENTS_LIMIT, NOTIFICATION_PAGE_SIZE, url, type Changes, type FirstCopy } from "@note/protocol";
import type { Logger } from "../logger.js";
import type { WarmedResponse as WarmedAnswer } from "../origin.js";

/**
 * The walk behind the "Everything" setting (ADR 0041).
 *
 * ADR 0041 decided that the local copy is a cache of what the platform answered, and that
 * "Everything" is therefore **a walk that asks for the same URLs the client would, not a special
 * export**. The setting shipped, the store was built to receive it, `store.ts` referred to this class
 * by name — and the walk itself did not exist, so choosing "Everything" only turned eviction off.
 * Somebody who chose it and waited got nothing, which is what this fixes.
 *
 * ### What it asks for
 *
 * Per container: its row, its children (every page), its §5 text projection, the blobs it references,
 * and its CRDT snapshot — which is not cached but **applied into the local peer**, because that is
 * what makes a document readable offline rather than a row nothing reads. Plus the plugin registry.
 *
 * ### What it will not ask for, and why that is the point
 *
 * **Only reads the platform answers out of what it already holds.** No `mirror`, no `refresh`, no
 * plugin `search`. A MediaWiki site and a RocketChat room are mirrored lazily — the instance holds
 * the pages and the messages somebody has actually read, and the rest is upstream — so a walk that
 * reached for those endpoints would not be copying this instance, it would be *growing* it: pulling
 * somebody's whole wiki into Note as a side effect of a checkbox about disk space, with no budget
 * behind it and no one having asked.
 *
 * The endpoints below are all answered from the platform's own database and object store. The text
 * projection is the only one that reaches a plugin service at all, and `toText` is defined not to
 * fetch — RocketChat's says so in as many words, because "a projection that quietly fetched would be
 * a background job with no budget behind a read". So the copy of a mirrored thing goes exactly as far
 * as the mirror has, and one message no further.
 *
 * ### Rate
 *
 * **As fast as the server says it may go**, which is not a constant this file gets to guess. Every
 * answer carries `x-ratelimit-limit`, `x-ratelimit-remaining` and `x-ratelimit-reset`, so the walk
 * spends what is actually there: it goes at the rate the server's own limit implies, until the budget
 * is down to a small reserve, then waits out the window and goes again. An instance that raises
 * `API_READ_RATE_LIMIT` gets a proportionally faster copy with nothing changed here, which is the
 * right knob for somebody with tens of thousands of containers to reach for — and until 2026-09-01
 * that sentence was false, because a constant of fifty a second capped the walk below every budget
 * an operator could set. See {@link Backfill.gap}.
 *
 * The reserve — a tenth of the limit, and never less than twenty — is the whole of the politeness.
 * The limiter is keyed by address **and bearer** and this walk carries the window's own, so it is
 * spending the same budget the person using the app is spending; leaving a slice means a copy in
 * progress never makes the app it is running inside fail to open a container. A `429` is still
 * obeyed rather than retried through, as the backstop for a bucket shared with another window.
 *
 * ### Requests per container
 *
 * Four, and it was six. A listing already carries whole container rows in exactly the shape the
 * single-container route returns, so the walk **keeps them under their own URLs** instead of asking
 * for each one again; and a container the server says has no children has no tree document to fetch
 * either. On a hundred thousand containers that is two hundred thousand requests not made.
 *
 * Six of them are in flight at once, a level of the tree at a time. Pacing is a gate they all pass
 * through, so concurrency decides how completely the budget is used rather than how large it is.
 *
 * On a **second** pass over a copy that is already current, three of the four are answered out of the
 * copy and only the listing and the snapshots actually go out — which is what makes running a pass at
 * every launch affordable. See "What a pass is never allowed to skip" below.
 *
 * ### Interruptible, and resumed by restarting
 *
 * {@link stop} ends a pass wherever it is, and switching the setting away from "Everything" calls it.
 * There is no serialised frontier to resume from: a pass **skips the bodies the copy already holds and
 * is still fresh**, so starting again costs a walk of the tree rather than the download, and the
 * watermark in the store's `meta` table records when a pass last completed. That is the whole of the
 * resumption story and it is enough, because the expensive half is the bytes and the bytes are kept.
 *
 * ### What a pass is never allowed to skip
 *
 * **The listings.** See {@link Backfill.listing}. Skipping a body costs a day-old copy of something
 * the walk already knows about; skipping a listing costs the walk its *eyes*, because the frontier of
 * the tree is the listing. A pass that reads yesterday's page of children cannot see a container
 * created anywhere else since, so it never visits it, never copies its row, text, blobs or document,
 * and still reports `done`. That is a copy that is quietly a day behind the sidebar drawn on top of
 * it, and it is what was reported on 2026-09-01.
 */

/** What {@link Backfill}'s first-copy pager and its consumers share while a first copy runs. */
interface FirstCopyRun {
    /** Every container the pager has listed, in order. */
    readonly ids: string[];
    /** Chunks listed and not yet taken by a consumer. */
    readonly queue: WalkedContainer[][];
    /** Raised whenever the queue or `listing` changes. */
    readonly wake: Signal;
    /** Whether more chunks may still come. */
    listing: boolean;
    /** Whether the paging reached the route's own end rather than stopping short. */
    complete: boolean;
    /** The clock of the first page. */
    watermark: number | undefined;
}

/** What a container's row looks like to this walk. It reads three fields and ignores the rest. */
interface WalkedContainer {
    id: string;
    type: string;
    title?: string;
    /**
     * The server's own claim about whether anything is under this. It may over-promise for a type
     * that pages its children, which costs an empty listing; the walk never uses it to skip a
     * listing, only to skip the tree document a leaf cannot have.
     */
    hasChildren?: boolean;
}

interface ContainerPage {
    items: WalkedContainer[];
    nextCursor: string | null;
}

/** A blob a container references, from `GET /api/containers/:id/blobs`. */
interface BlobRow {
    id: string;
    size?: number;
}

export interface BackfillProgress {
    /**
     * There is no `stopped`. A pass that ends early always ends for a reason somebody can act on —
     * no session yet, the setting changed, the app closing — and reporting that as a bare "paused"
     * told the person watching nothing at all. `idle` plus {@link BackfillProgress.message} is the
     * same fact with the reason attached.
     */
    state: "idle" | "running" | "waiting" | "done" | "failed";
    /** Containers the walk has finished with — the numerator of the bar. */
    containers: number;
    /**
     * Containers it knows exist: the finished ones plus everything still queued.
     *
     * **Not a denominator, whatever it looks like.** It counts what this pass has *heard of*, so on a
     * first copy it is the same number as {@link containers} and a bar built on it reads `N of N`
     * from the first page. {@link total} is the denominator; this is kept because it is the only
     * thing a walk that is still discovering can say about what is ahead of it.
     */
    discovered: number;
    /**
     * **How many containers this account can read** — the real denominator, from the server.
     *
     * `readableSet` is materialised in full on every page of `firstCopy` in order to slice one out of
     * it, so its length costs nothing and is the size of the whole job. Absent against a server too
     * old to send it, and absent has to stay different from zero: a copy of nothing and a copy whose
     * size is unknown are not the same picture.
     */
    total?: number;
    /** Requests it has made — a request it skipped because the copy holds it is not one. */
    requests: number;
    /** Paths it skipped because the copy already had them, fresh. */
    skipped: number;
    /**
     * Documents folded into the local peer — the half of the copy that decides whether a container
     * opened offline has anything in it.
     *
     * Reported separately because it is the one number whose being zero is invisible everywhere else:
     * a walk that copied every row, listing, projection and blob on the instance and not one document
     * looks finished, reports no failure, and leaves every page somebody has not already opened blank.
     * That is exactly what a `requirePluginService` guard on `GET /api/containers/:id/crdt` did until
     * 2026-09-01 — the walk carries the window's user bearer, so every one of these was refused.
     */
    documents: number;
    /** Bytes of blob content fetched in this pass. The rest is small by comparison. */
    bytes: number;
    startedAt?: string;
    finishedAt?: string;
    /** When a `waiting` pass expects to move again, so a panel can count down rather than sit there. */
    resumesAt?: string;
    /** What it is waiting for, or why it stopped. Always set when it is not simply running. */
    message?: string;
    /**
     * Which kind of work this is, which the numbers cannot say.
     *
     * A pass over a copy that already exists reads the change feed and usually finishes in a second
     * (ADR 0103); the first pass on a machine walks the whole tree and takes as long as it takes.
     * Both report `running` with containers ticking up, and from outside they were the same thing —
     * so "it is still going after ten minutes" had no answer, when the answer is that this is the
     * first pass and it is walking an instance.
     */
    phase?: "registry" | "changes" | "walking" | "bodies" | "shares";
    /**
     * The **first container of the batch being copied**, not the only one.
     *
     * A chunk is up to `CONTENTS_LIMIT`, and the name does not change until the whole chunk's
     * children, texts, blob bytes and documents are done — so read as "the container being copied at
     * this moment" it looks like one container taking twenty seconds. Whoever renders it should say
     * so; `client/src/lib/offline.ts` does.
     */
    current?: { id: string; title?: string };
}

export interface BackfillOptions {
    /**
     * Fetches one path and keeps it, exactly as a proxied `GET` would. See `LocalOrigin.warm`.
     *
     * `keep: false` for the answers the walk wants the bytes of rather than the response — the CRDT
     * snapshots, which go into the peer and are never read back out of the cache.
     */
    warm(path: string): Promise<WarmedAnswer | undefined>;
    /**
     * Fetches one path and **keeps nothing**, for an answer this wants the bytes of rather than the
     * response. Its own method rather than an option on {@link warm}, because as an option it was
     * dropped by the wiring for a whole release — see `LocalOrigin.peek`.
     */
    peek(path: string): Promise<WarmedAnswer | undefined>;
    /** Keeps a body the walk already has, under the URL a client would have fetched it from. */
    keep(path: string, contentType: string, body: Buffer): void;
    /**
     * Every container's children are now known in full, because the copy holds the whole readable set.
     *
     * Only a **complete** first copy may say this, and it is why {@link initial} says it at the end
     * rather than per page. A listing is answered from rows now (ADR 0135), and the model refuses a
     * level it has not seen to its end — which, when the rows arrive from `/api/containers/all`
     * rather than from listings, is every level. This is the claim that the set is closed: if the
     * copy has every container this account can read, then it has every child of every one of them.
     */
    levelsKnown?(containerIds: readonly string[]): Promise<void>;
    /** What the copy holds for a path, so the walk can skip fetching what it already has. */
    held(path: string): { body: Buffer; fetchedAt: number } | undefined;
    /** The store's small key/value table, for the watermark. */
    store: { meta(key: string): string | undefined; setMeta(key: string, value: string): void };
    /**
     * The CRDT peer (ADR 0042), if this installation has one.
     *
     * A snapshot is applied into it rather than left in the response cache, because nothing reads
     * that URL: documents reach the shell over the socket, and offline they come from here.
     */
    documents?: {
        apply(containerId: string, kind: "content" | "tree", payload: Uint8Array): boolean;
        /** Whether this peer already holds that document, which is what the clock lets the walk skip. */
        has(containerId: string, kind: "content" | "tree"): boolean;
    };
    /**
     * Removes a container from the copy — the response cache and the offline index both (ADR 0103).
     *
     * Fed by the change feed's `removed` since ADR 0103. It used to be fed by a diff at the end of a
     * full pass, for the reason that diff existed: a feed over a table cannot report a row that has
     * been deleted out of it. The server now writes a tombstone when it destroys one, so a removal is
     * something this copy is *told* rather than something it has to enumerate the instance to notice.
     */
    forget?: (containerId: string) => void;
    /**
     * One container and everything under it, as the copy understands the tree.
     *
     * Only for a share that was withdrawn, which is the one disappearance that is not a removal: the
     * rows still exist, they are simply no longer readable here, so there is no tombstone and the copy
     * has to work the subtree out for itself. Bounded by what was shared.
     */
    descendants?: (containerId: string) => Promise<string[]>;
    /**
     * Told when this account has gained a share since the copy last looked.
     *
     * Kept answers that were true of what the account could read — "this picture is an export of
     * nothing you may see" — may be false now, and the origin answers those from the copy while
     * connected (`LocalOrigin`, `blobSource`). This is where they are let go of.
     */
    accessGained?: () => void;
    log: Logger;
    /**
     * Told whenever the numbers move, which is on every request. Optional, and deliberately not an
     * IPC push: the settings section reads the same progress off the `note:offline` answer it
     * already calls, so reporting it live would cost a bridge method and therefore a raised
     * `nativeContract` — a new installer for every desktop client — to save a poll while a panel is
     * open. This is what the main process logs the ends of passes with.
     */
    onProgress?: (progress: BackfillProgress) => void;
    /** Overridable so a test does not spend real seconds proving it paced itself. */
    burstPerSecond?: number;
    sleep?: (ms: number) => Promise<void>;
}

/** The watermark's key in the store's `meta` table. */
export const completedAtKey = "backfill.completedAt";

/** Which walk wrote that watermark. See {@link walkVersion}. */
export const walkKey = "backfill.walk";

/**
 * Where this copy stands on the instance's clock (ADR 0103): the `watermark` of the last change feed
 * this walk read to the end. Absent means "this copy has never been told", and the answer to *that* is
 * the one walk of the tree that remains.
 */
export const watermarkKey = "backfill.watermark";

/**
 * The ids currently shared with this account, as of the last pass.
 *
 * A share is the one thing that changes what this copy may hold without changing any row: granted, a
 * subtree appears out of somebody else's tree; withdrawn, it stops being readable while every row of
 * it still exists, so no tombstone is written and nothing on the feed will ever mention it. One
 * request per pass, compared against this, is the whole mechanism (ADR 0103).
 */
export const sharesKey = "backfill.shares";

/**
 * What this walk copies, as a number that goes up when that changes.
 *
 * A watermark says "a pass finished", and the value of that claim depends entirely on what a pass was
 * fetching at the time. Version 1 could not fetch a single document — the route refused the window's
 * bearer — so every installation carrying a version 1 watermark holds a copy with no content in it and
 * would, on the old rule, wait up to six hours before finding out. Treating that watermark as absent
 * makes the next launch redo the walk, which is what actually delivers the fix to somebody who already
 * chose "Everything" and already waited once.
 */
export const walkVersion = 4;

/**
 * How fast to go against a server that has **not said** what it will take.
 *
 * Not politeness — the reserve is what does that — but a floor under the gap between requests, so a
 * server sending no rate-limit headers at all is walked briskly rather than flooded. When a server
 * does state a limit, {@link Backfill.perSecond} spends that instead: this number used to apply
 * either way, which quietly made it the walk's real ceiling and the class's "as fast as the server
 * says it may go" a claim rather than a description.
 */
const burstPerSecond = 50;

/**
 * The absolute ceiling, whatever a header says.
 *
 * A limit is read off a response, and a response can be wrong — a proxy that rewrites headers, a
 * window that is not the minute this assumes. Five hundred a second is roughly half of what the
 * platform measurably answers on one box, so a misread header costs a burst rather than an outage.
 */
const maxPerSecond = 500;

/**
 * How many requests are in flight at once.
 *
 * Raised from six with the budget: over a tunnel or a VPN — which is how a desktop app usually
 * reaches its instance — the round trip, not the rate limit, is what decides throughput, and the only
 * answer to a round trip is to have more than one in the air. Twelve containers in flight is still
 * modest against a server that answers 800 reads a second at six.
 */
const concurrency = 12;

/**
 * How many children are asked for at a time.
 *
 * The same number the shell's sidebar asks with, and that is the whole point: the copy is keyed by
 * `pathname + search` (ADR 0041), so a walk that pages by 200 and a shell that asks for 500 fill and
 * read two different rows. Both now go through `url("containerChildren", …)`, which is the one place
 * the string is assembled — see ADR 0107.
 */
const pageSize = 200;

/**
 * A list in batch-sized pieces, which is the unit every read here now works in.
 *
 * {@link CONTENTS_LIMIT} is the protocol's, not a number chosen twice: the server caps a batched read
 * at exactly this and silently takes the first hundred, so asking with more would quietly drop the
 * rest — a copy that believed it had walked containers nobody ever fetched.
 */
function inChunks<T>(items: T[]): T[][] {
    const chunks: T[][] = [];
    for (let at = 0; at < items.length; at += CONTENTS_LIMIT) {
        chunks.push(items.slice(at, at + CONTENTS_LIMIT));
    }
    return chunks;
}

/** How many changes are read from the feed in one request. */
const changeBatch = 500;

/**
 * How many feed pages one pass will read before leaving the rest for the next.
 *
 * There is no longer a "too far behind, walk instead" rule — that rule *was* the O(n), and on an
 * instance where most containers are written once and kept for ever it fired for a copy that was a
 * few thousand changes stale and re-listed tens of thousands of rows to catch up on them. Paging is
 * strictly cheaper: the work is proportional to what changed, and a machine that has been off for a
 * month pays for a month of changes rather than for the whole instance.
 *
 * The cap is only so that one pass ends. Whatever is left is the next pass's first page, and the
 * watermark in between is real — five hundred thousand changes is a hundred pages, and after them the
 * copy is a hundred pages further on rather than back where it started.
 */
const maxFeedPages = 100;

/**
 * How many containers a first copy asks for at a time (ADR 0103) — the route's cap, deliberately.
 *
 * The ACL scan behind that route costs about the same whatever the page size (245 ms for 500 rows on
 * the development instance, 226 ms for 2,000), so asking for half as much means paying the fixed cost
 * twice as often. `firstCopyQuerySchema` caps it at 1,000.
 */
const copyBatch = 1000;

/**
 * How many pages of the first copy one pass will read.
 *
 * `limit=500`, so this is half a million containers — far past anything an account holds, and there
 * to bound a loop rather than to express a policy. The development instance's busiest account reads
 * about twenty pages.
 */
const maxCopyPages = 1000;

/**
 * How many chunks of bodies are fetched at once, during the first copy.
 *
 * **Measured, on the whole thing rather than on the requests**: the real `Backfill` against the
 * development instance's admin account — 10,111 readable containers, a real `LocalStore` underneath
 * — copied in 20.1s at four chunks (504 a second), 13.3s at eight (761), 12.7s at twelve (797) and
 * 13.2s at sixteen (764). Eight is the knee, and past it the server is the limit rather than this:
 * it is one process doing a recursive ACL resolve, a text projection and a Loro export per batch.
 *
 * Before any of this the four requests behind a chunk were awaited one after the next and one chunk
 * ran at a time, which was **112 a second** — the rate that was reported as too slow, and the same
 * number a request-level benchmark of the old shape gives.
 *
 * Not larger, deliberately. Thirty-two requests in flight is a copy that a person using the app
 * while it runs would feel, and the last of the throughput is not worth that.
 */
const bodyConcurrency = 8;

/**
 * How many chunks may be queued ahead of the consumers before the pager waits.
 *
 * The bound is what keeps a copy of a very large instance from holding every row it has listed in
 * memory: the pager runs far ahead of the bodies otherwise — a page of a thousand rows costs about
 * 40ms and its bodies about 1.4 seconds — and on a hundred thousand containers that is the whole set
 * in memory, for nothing. Two rounds' worth, so a consumer never waits for a page.
 */
const queuedChunks = bodyConcurrency * 2;

/**
 * A promise everybody waiting on the queue is woken by.
 *
 * The producer waits on it for room and the consumers wait on it for work, which is one signal
 * rather than two because every raise re-checks a condition the waiter owns. Small enough to sit
 * here: an async queue library for eight lines would be a dependency in the main process, which is
 * the one place in this repo where a dependency is also an installer.
 */
class Signal {
    private waiting: (() => void)[] = [];

    wait(): Promise<void> {
        return new Promise<void>((resolve) => this.waiting.push(resolve));
    }

    raise(): void {
        const waiting = this.waiting;
        this.waiting = [];
        for (const resolve of waiting) {
            resolve();
        }
    }
}

/** How long a copy of a path is trusted before a pass fetches it again. */
const freshFor = 24 * 60 * 60 * 1000;

/** What the walk waits when the server says the bucket is empty and does not say for how long. */
const defaultBackoffMs = 60_000;

/**
 * How long to wait before asking again after a request **did not come back at all** — a timeout, a
 * reset connection, a tunnel that dropped for a moment. One entry per retry; after the last, the pass
 * stands down and the next tick carries on from where it got to.
 *
 * A pass used to end `failed` on the first of these. On a first copy that is every body batch in
 * flight thrown away along with the pager, a watermark never written, and the whole copy started
 * again from its first page a minute later — reported as "the initial fetch ran into a timeout several
 * times". A server that is slow for a moment is the ordinary case over a VPN, not a failure.
 */
const unansweredBackoffMs = [2_000, 10_000, 30_000];

/** What is left for the interactive session: a tenth of the limit, and never a trivial number. */
function reserveFor(limit: number): number {
    return Math.max(20, Math.floor(limit * 0.1));
}

/**
 * The "Everything" walk (ADR 0041): copies every container this account can read, and what each
 * is made of, and keeps the copy current on later passes.
 */
export class Backfill {
    private progressState: BackfillProgress = {
        state: "idle",
        containers: 0,
        discovered: 0,
        requests: 0,
        skipped: 0,
        bytes: 0,
        documents: 0
    };
    /** Whether this pass has already said out loud that the server will not give it documents. */
    private saidRefused = false;
    /** Why the current pass gave up, so the end of it can say something better than "paused". */
    private standDown: string | undefined;
    private running = false;
    private cancelled = false;
    /** The gap to leave between requests when the server has said nothing about its budget. */
    private readonly unstatedGapMs: number;
    private readonly sleep: (ms: number) => Promise<void>;
    private lastRequestAt = 0;
    /** What the server last said was left of this caller's minute, and when the minute turns over. */
    private budget: { limit: number; remaining: number; resetAt: number } | undefined;

    constructor(private readonly options: BackfillOptions) {
        this.unstatedGapMs = 1000 / (options.burstPerSecond ?? burstPerSecond);
        this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms).unref?.()));
    }

    progress(): BackfillProgress {
        return this.progressState;
    }

    /**
     * When a pass last ran to the end, or undefined if one never has — **or if the pass that wrote it
     * was copying less than this one does**, which is the same thing from the outside. See
     * {@link walkVersion}.
     */
    completedAt(): string | undefined {
        if (Number(this.options.store.meta(walkKey) ?? 0) < walkVersion) {
            return undefined;
        }
        return this.options.store.meta(completedAtKey);
    }

    /**
     * The share reconcile on its own, for a reconnect (ADR 0103) — in every mode that keeps rows, not
     * only the "Everything" the walk runs in.
     *
     * Withdrawn shares are forgotten with their subtrees, exactly as a pass forgets them. A share that
     * appeared is **not** walked here: the push already carries its rows, and walking is the pass's
     * business, with the pass's pacing and progress. It is left unrecorded so that the next
     * "Everything" pass still sees it as gained.
     *
     * Asks with `peek` directly rather than through the pass's request path, which reports progress
     * and stands a pass down on a failure — neither of which a sweep outside a pass should touch. Only
     * a 200 is an answer; anything else leaves the recorded shares where they are. Stands down while a
     * pass is running, because a pass reconciles shares at its end and two diffs of one `meta` line
     * would race.
     */
    async reconcileSharesNow(): Promise<void> {
        if (this.running) {
            return;
        }
        const answer = await this.options.peek(url("containerShares"));
        if (answer?.status !== 200) {
            return;
        }
        const parsed = this.parse<{ withMe?: WalkedContainer[] }>(answer.body);
        if (!parsed || !Array.isArray(parsed.withMe)) {
            return;
        }
        const shares = await this.settleShares(parsed.withMe, false);
        if (shares.gained > 0 || shares.lost > 0) {
            this.options.log.info({ ...shares }, "reconciled shares after reconnecting");
        }
    }

    /**
     * Starts a pass, unless one is already running.
     *
     * Returns immediately: this is a background copy, and the caller — the settings handler, or the
     * launch path — has nothing to wait for. Failures land in {@link progress}, which is what the
     * settings section renders, rather than in a rejected promise nobody is holding.
     */
    start(): void {
        if (this.running) {
            return;
        }
        this.running = true;
        this.cancelled = false;
        this.standDown = undefined;
        this.saidRefused = false;
        this.report({
            state: "running",
            containers: 0,
            discovered: 0,
            requests: 0,
            skipped: 0,
            bytes: 0,
            documents: 0,
            startedAt: new Date().toISOString()
        });
        void this.pass()
            .then(() => this.passReturned())
            .catch((error: unknown) => {
                this.options.log.warn({ err: error }, "the local copy could not finish its pass");
                this.report({
                    ...this.finished(),
                    state: "failed",
                    finishedAt: new Date().toISOString(),
                    message: error instanceof Error ? error.message : String(error)
                });
            })
            .finally(() => {
                this.running = false;
            });
    }

    /**
     * Reports a pass that returned: idle, with the reason, when it was stopped; otherwise done, with
     * the walk it completed written down.
     */
    private passReturned(): void {
        if (this.cancelled) {
            this.report({
                ...this.finished(),
                state: "idle",
                finishedAt: new Date().toISOString(),
                message: this.standDown ?? "Stopped. It carries on from here next time."
            });
            return;
        }
        this.options.store.setMeta(completedAtKey, new Date().toISOString());
        this.options.store.setMeta(walkKey, String(walkVersion));
        this.report({ ...this.finished(), state: "done", finishedAt: new Date().toISOString() });
        this.options.log.info(
            {
                containers: this.progressState.containers,
                requests: this.progressState.requests,
                documents: this.progressState.documents
            },
            "the local copy finished a pass"
        );
    }

    /**
     * The progress a pass has left behind, with the two live fields taken off it.
     *
     * `current` and `phase` are statements about work in flight, and a finished pass has none — a
     * panel that went on naming the last container copied would say the walk was on it for as long
     * as the app ran.
     */
    private finished(): BackfillProgress {
        const settled = { ...this.progressState };
        delete settled.current;
        delete settled.phase;
        return settled;
    }

    /** Ends the pass wherever it has got to. What it has already copied stays copied. */
    stop(reason = "Stopped. It carries on from here next time."): void {
        this.standDown ??= reason;
        this.cancelled = true;
    }

    // --- the walk ---------------------------------------------------------------------------------

    /**
     * One pass (ADR 0103).
     *
     * **The instance is walked exactly once, ever** — on the launch where this copy has no watermark
     * and therefore holds nothing to be brought up to date. After that every pass reads the change
     * feed: what changed, and what was destroyed. A launch on a day when nothing happened costs three
     * requests, and a launch after a month away costs one page per five hundred changes.
     *
     * That is the whole of the redesign in ADR 0103. Before it there was a second, unconditional walk
     * every twenty-four hours, and a rule that fell back to one whenever more than five hundred things
     * had changed — both there to find deletions the feed could not report. The server now reports
     * them, so both are gone, and with them the assumption that a copy of an instance costs a pass
     * over the instance. On a platform whose premise is that most containers are written once and kept
     * indefinitely, that assumption was the entire cost.
     */
    /**
     * The handful of answers the shell asks for on **every** launch, warmed under the URL it asks with.
     *
     * These are classified `copy` and nothing walks them, on the reasoning that their URL never varies
     * — so an ordinary online launch stores the identical key and the walk would only be fetching what
     * the window just fetched. That holds while the copy is only ever added to. It stops holding the
     * moment it is emptied: turning the offline setting to Nothing runs `LocalStore.clear()`, and a
     * pass then refills containers and nothing else. Relaunch before the window has been online again
     * and the shell has no container types, no instance settings, no layout and no notifications —
     * five 503s, of which the notification centre's is the one somebody sees, because it is the only
     * one with a toast.
     *
     * Reported the day after "Nothing, then Everything" was the advice for something else, which is
     * exactly the sequence that produces it.
     *
     * `authMe` is **not** here although the table calls it `copy`, and cannot be: `storeFor` refuses
     * to keep anything under `/api/auth/`, because a session is the one thing a copy must not outlive.
     * Nothing offline asks for it either — `GET /api/auth/me` has one caller, the export view — so it
     * is a classification with no consequence rather than a gap to fill.
     *
     * Cheap, and self-limiting: {@link fetch} skips what the copy already holds and is still fresh, so
     * on an ordinary pass this is five conditional requests and usually none. `notifications` carries
     * the page size the centre asks with, which is why that number lives in `@note/protocol` — a limit
     * the client kept to itself would be a row nothing ever reads.
     */
    private async launchRoutes(): Promise<void> {
        for (const path of [
            url("containerTypes"),
            url("instanceSettings"),
            url("viewGroups"),
            url("notifications", { limit: String(NOTIFICATION_PAGE_SIZE) }),
            url("notificationMutes")
        ]) {
            if (this.cancelled) {
                return;
            }
            await this.fetch(path);
        }
    }

    private async pass(): Promise<void> {
        // The registry first: it is one request, it is what the shell asks for on every launch, and
        // the outbox reads `deferrable` out of it when there is no server to ask.
        //
        // The **runtime** view of it, which every signed-in person may read. It used to be
        // `GET /api/plugins`, the administrative list, which answers 403 to a member — so on their
        // machine the copy held no registry at all and no plugin action could ever be deferred
        // (ADR 0102). It is also the smaller answer, and the one the shell itself asks for, so this
        // warms the row the shell will read rather than a second one beside it.
        this.report({ ...this.progressState, phase: "registry" });
        await this.fetch(url("pluginRuntime"));
        await this.launchRoutes();

        if (this.standing() > 0) {
            this.report({ ...this.progressState, phase: "changes" });
            await this.catchUp();
            return;
        }
        this.report({ ...this.progressState, phase: "walking" });
        await this.initial();
    }

    /**
     * Every pass after the first: what has changed since the watermark, and what has gone.
     *
     * Pages until the server says it is complete, rather than giving up and walking. That giving-up
     * rule is what ADR 0103 removed: it turned "a lot has changed" into "re-list the whole instance",
     * which on a tree of tens of thousands of rarely-touched containers is the most expensive possible
     * answer to a cheap question.
     */
    private async catchUp(): Promise<void> {
        let pages = 0;
        let rows = 0;
        let removed = 0;
        const since = this.standing();

        for (; pages < maxFeedPages && !this.cancelled; pages += 1) {
            const watermark = Number(this.options.store.meta(watermarkKey) ?? 0);
            const feed = await this.live<Changes>(url("containerChanges", { since: watermark, limit: changeBatch }));
            if (!feed) {
                // No answer at all: no bearer, no server, or a refusal. Not a failure and not a reason
                // to walk — the watermark stands, and the next pass asks the same question.
                return;
            }
            rows += feed.rows.length;
            removed += feed.removed.length;
            // Heard of before it is applied, so the panel is not left on "starting…" for the whole of a
            // long catch-up — a launch after a busy day is many pages, and nothing moved until the end.
            this.report({ ...this.progressState, discovered: this.progressState.discovered + feed.rows.length });
            await this.apply(feed);
            this.report({ ...this.progressState, containers: this.progressState.containers + feed.rows.length });
            /*
             * **The watermark is written per page, not at the end.**
             *
             * A pass that is interrupted half way through a month of changes has still made a month's
             * worth of progress minus one page, and the next one starts from there. Written after
             * `apply`, so a crash between them costs a repeat rather than a gap — every one of those
             * operations is idempotent, and the copy would rather do a page twice than never.
             */
            this.options.store.setMeta(watermarkKey, String(feed.watermark));
            if (feed.complete) {
                pages += 1;
                break;
            }
        }

        // The one disappearance the feed cannot report, and the only request this adds to a quiet pass.
        const shares = await this.reconcileShares();

        this.report({
            ...this.progressState,
            containers: Math.max(this.progressState.containers, rows),
            discovered: Math.max(this.progressState.discovered, rows)
        });
        this.options.log.info(
            { since, to: this.options.store.meta(watermarkKey), pages, rows, removed, shares },
            "the local copy caught up from the change feed"
        );
    }

    /**
     * Where this copy stands, or `0` if that cannot be trusted.
     *
     * A watermark is a claim that everything below it is already here, and the claim is only as good
     * as the pass that made it. A copy written by walk 3 or earlier was maintained by a sweep that
     * deleted one row in five of everything it forgot, and by a full pass that no longer exists to
     * repair it — so its watermark is read as absent and the copy is made again from the top. That is
     * a one-off cost on upgrade, and the alternative is a copy that carries its old junk for ever
     * because nothing will ever enumerate it again.
     */
    private standing(): number {
        if (Number(this.options.store.meta(walkKey) ?? 0) < walkVersion) {
            return 0;
        }
        return Number(this.options.store.meta(watermarkKey) ?? 0);
    }

    /**
     * One page of the feed, applied to the copy.
     *
     * Typed as the protocol's own `Changes` rather than a local guess at its shape. It used to be an
     * inline structural type, which compiled perfectly on the day the feed stopped carrying
     * `deletedAt` at the top level — every container would have read as live, and nothing anywhere
     * would have said so.
     */
    private async apply(feed: Pick<Changes, "rows" | "documents" | "removed">): Promise<void> {
        // Truthiness, not `!== null`: a row is in the trash when it says so, and anything else — null,
        // or a field an older server did not send — is a live container. The strict comparison read a
        // missing `deletedAt` as a deletion, which is the one direction this must never guess wrong in.
        const gone = feed.rows.filter((row) => Boolean(row.container.deletedAt));
        const live = feed.rows.filter((row) => !row.container.deletedAt);
        // The parents whose listings this invalidates: where a changed container is now, and — for a
        // container that has gone — where it was, which is the listing that has lost a row.
        const parents = new Set<string>();
        for (const row of feed.rows) {
            if (row.container.parentId) {
                parents.add(row.container.parentId);
            }
        }

        /*
         * **The rows themselves, straight into the copy** (ADR 0103).
         *
         * The feed carries whole containers now, so this is the platform's own answer for each one,
         * delivered without asking — the same trick {@link rows} has always played with the rows a
         * listing carried, applied to the feed. Before this the walk knew only which ids had moved and
         * had to fetch each one back.
         */
        this.rows(live.map((row) => row.container));

        /*
         * **Destroyed, and merely in the trash, are both forgotten here — and they are not the same.**
         *
         * `removed` is a tombstone: the row is gone from the instance and is never coming back, which
         * is what this copy could not be told before ADR 0103. A row with `deletedAt` set is in the
         * trash and could be restored, and is dropped from the copy anyway because the copy is what
         * this account can *open* — a restore bumps `rev`, so it arrives on a later feed as an
         * ordinary change and is copied back.
         */
        for (const id of feed.removed) {
            this.options.forget?.(id);
        }
        for (const row of gone) {
            this.options.forget?.(row.container.id);
        }
        // Batched exactly as the walk is (ADR 0132). A quiet instance makes this one request instead
        // of one; a busy one — or a first catch-up after a long time away — is where it tells.
        for (const chunk of inChunks([...parents])) {
            if (this.cancelled) {
                return;
            }
            // Fetched afresh, like every listing: it is the frontier, and a held copy of it is exactly
            // the staleness this whole mechanism is about.
            this.rows(await this.children(chunk));
        }
        for (const chunk of inChunks(live.map((row) => row.container.id))) {
            if (this.cancelled) {
                return;
            }
            await this.texts(chunk);
            await this.blobs(chunk);
        }
        for (const kind of ["content", "tree"] as const) {
            const ids = feed.documents.filter((entry) => entry.kind === kind).map((entry) => entry.containerId);
            for (const chunk of inChunks(ids)) {
                if (this.cancelled) {
                    return;
                }
                await this.snapshots(chunk, kind);
            }
        }
    }

    /**
     * What other people have shared, against what they had shared last time.
     *
     * The one hole the removals log does not fill. A withdrawn share destroys nothing — every row is
     * still there, in the sharer's tree, exactly as it was — so there is no tombstone and no `rev` that
     * moved. All that changed is that this account may no longer read it, and the only party that can
     * notice is this one, by asking what it may read now and comparing.
     *
     * One request, and a set difference against a line in `meta`. A share that has appeared is walked,
     * because its subtree lives in a tree this copy has never been able to list and no feed page will
     * carry rows it could not read at the time. A share that has gone takes its subtree out of the copy.
     */
    private async reconcileShares(): Promise<{ gained: number; lost: number }> {
        const answer = await this.listing<{ withMe?: WalkedContainer[] }>(url("containerShares"));
        if (!answer) {
            return { gained: 0, lost: 0 };
        }
        return this.settleShares(answer.withMe ?? [], true);
    }

    /** The diff itself, against the share list an answer carried. See {@link reconcileShares}. */
    private async settleShares(
        withMe: readonly WalkedContainer[],
        walkGained: boolean
    ): Promise<{ gained: number; lost: number }> {
        const now = withMe.map((container) => container.id);
        const before = new Set(this.parseShares(this.options.store.meta(sharesKey)));
        const current = new Set(now);

        const lost = [...before].filter((id) => !current.has(id));
        for (const id of lost) {
            // `cancelled` is a pass's to read; a sweep outside one is not something `stop` ends.
            if (walkGained && this.cancelled) {
                return { gained: 0, lost: 0 };
            }
            // Deepest first is not needed — `forget` is per id and order-free — but the subtree has to
            // be read *before* anything is forgotten, or the parent links it walks are already gone.
            const subtree = (await this.options.descendants?.(id)) ?? [id];
            for (const child of subtree) {
                this.options.forget?.(child);
            }
        }

        const gained = withMe.filter((container) => !before.has(container.id));
        if (gained.length > 0) {
            this.options.accessGained?.();
        }
        if (!walkGained) {
            /*
             * A reconnect's sweep in a mode that does not walk (ADR 0103). What it records is what it
             * *checked*: the shares that are still there. A share that appeared is left unrecorded, so a
             * later "Everything" pass still sees it as gained and walks it — recording it here would
             * be claiming a subtree nothing copied.
             */
            this.options.store.setMeta(sharesKey, JSON.stringify([...before].filter((id) => current.has(id))));
            return { gained: gained.length, lost: lost.length };
        }
        if (gained.length > 0) {
            this.rows(gained);
            await this.walkFrom(gained);
        }

        this.options.store.setMeta(sharesKey, JSON.stringify(now));
        return { gained: gained.length, lost: lost.length };
    }

    private parseShares(value: string | undefined): string[] {
        if (!value) {
            return [];
        }
        try {
            const parsed = JSON.parse(value) as unknown;
            return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
        } catch {
            return [];
        }
    }

    /**
     * The first copy, and the only walk of the tree that remains (ADR 0103).
     *
     * A feed says what *changed*; a machine holding nothing needs what there *is*, and no watermark
     * can express that. So this runs exactly once per copy — on the launch where `meta` has no
     * watermark — and every pass after it is a feed read. Thrown-away copies and a changed account
     * come back through here too, which is right: those are new copies.
     */
    private async initial(): Promise<void> {
        /*
         * **The share list, which is the one thing neither route carries.**
         *
         * `/api/containers/all` returns the shared containers themselves; what it does not say is
         * *which* of them were the grants, and that is what the next pass diffs against to notice a
         * share that has been withdrawn (ADR 0103). Fetched first, because a copy that recorded a
         * watermark without it would treat every share it just copied as newly granted.
         */
        const shares = await this.listing<{ withMe?: WalkedContainer[] }>(url("containerShares"));

        if (await this.copyEverything()) {
            this.options.store.setMeta(sharesKey, JSON.stringify((shares?.withMe ?? []).map((row) => row.id)));
            return;
        }
        // A first copy that stood down is not an instance too old for the route: walking instead
        // would start the whole copy again the slow way, against a server that has just stopped
        // answering.
        if (this.cancelled) {
            return;
        }

        /*
         * **The clock, read before the walk rather than after it** (ADR 0103).
         *
         * What this pass is about to copy is the instance as it stands now, so the watermark it earns
         * is now — and taking it afterwards would silently claim everything that changed *during* the
         * walk, which is exactly what a pass over a large tree gives other people time to do. Read
         * first, the worst case is re-reporting a change this pass already picked up.
         *
         * `since: 0` because nothing is read out of the answer except `now`; the row that comes back
         * with it is thrown away, which is cheaper than a route of its own.
         */
        const clock = await this.live<{ now: number }>(url("containerChanges", { since: 0, limit: 1 }));

        const own = (await this.listing<WalkedContainer[]>(url("containerRoots"))) ?? [];

        /*
         * **And what other people have shared** (ADR 0112), which is the one part of the sidebar the
         * walk cannot reach by descending.
         *
         * A shared folder lives in the *sharer's* tree, six levels inside a root this account has
         * never been able to list, so every walk that started at `containerRoots` copied everything
         * except the section the app draws at the bottom of the sidebar. Offline, that reads as
         * nothing having been shared — which is indistinguishable from a share that was withdrawn,
         * and is the failure ADR 0107 exists to stop being invisible.
         *
         * A listing, not a body: it is the frontier of a second tree, and the reasoning in
         * {@link listing} applies to it exactly. The answer is also what the shell reads back for its
         * Shared section, names and all, so copying it is both halves of the job.
         */
        // De-duplicated against the roots: a *root* somebody shared is in both answers, and visiting
        // it twice would copy an entire second account's tree a second time.
        const ownIds = new Set(own.map((container) => container.id));
        const shared = (shares?.withMe ?? []).filter((container) => !ownIds.has(container.id));

        const roots = [...own, ...shared];
        this.rows(roots);
        await this.walkFrom(roots);

        if (this.cancelled) {
            return;
        }

        /*
         * **Written last, and both together.**
         *
         * The watermark is what turns every later pass into a feed read, and the share list is what
         * the next pass compares against — a copy that recorded the first without the second would
         * treat every share it just walked as newly granted and walk them all again.
         */
        this.options.store.setMeta(sharesKey, JSON.stringify((shares?.withMe ?? []).map((row) => row.id)));
        if (clock?.now !== undefined) {
            this.options.store.setMeta(watermarkKey, String(clock.now));
        }
    }

    /** One page of the first copy, counted as discovered; the bodies phase begins with the first. */
    private reportFirstCopyPage(answer: FirstCopy): void {
        /*
         * **`containers` is not touched here, and that is the fix rather than an omission.**
         *
         * It means "containers this pass has finished with", which is what `walkFrom` has
         * always counted. This path set it to the number of *rows* fetched instead, so it
         * reached the full count while the slow half had not started: `10111 of 10111` was
         * displayed for the whole of the part somebody is actually waiting on. Rows heard of
         * are `discovered`; rows finished with are counted by the consumers below.
         */
        this.report({
            ...this.progressState,
            discovered: this.progressState.discovered + answer.rows.length,
            // The one number here that is not a count of what has already happened. Taken
            // from the first page that carries one and then left alone: the server derives
            // it per page from a set it holds for five minutes, so a copy that outlives that
            // cache would otherwise watch its own denominator change underneath it.
            ...(this.progressState.total === undefined && typeof answer.total === "number" && { total: answer.total }),
            // The bodies begin with the first page, so this is what the pass is doing from
            // the moment it has anything at all.
            phase: "bodies"
        });
    }

    /** Names the chunk's first container as the one the pass is on, if the chunk has one. */
    private reportCurrent(chunk: readonly WalkedContainer[]): void {
        const first = chunk[0];
        if (first) {
            this.report({
                ...this.progressState,
                current: { id: first.id, ...(first.title && { title: first.title }) }
            });
        }
    }

    /**
     * One consumer of the first copy's queue: takes a chunk, fetches its bodies and counts it, until
     * the queue is empty and `listing` says no more chunks are coming.
     */
    private async copyQueued(queue: WalkedContainer[][], wake: Signal, listing: () => boolean): Promise<void> {
        while (!this.cancelled) {
            const chunk = queue.shift();
            if (!chunk) {
                if (!listing()) {
                    return;
                }
                await wake.wait();
                continue;
            }
            // There is room on the queue now, which is what the pager may be waiting for.
            wake.raise();
            this.reportCurrent(chunk);
            await this.bodies(chunk);
            this.report({ ...this.progressState, containers: this.progressState.containers + chunk.length });
        }
    }

    /**
     * **The first copy, asked of the ACL rather than discovered by descending** (ADR 0103).
     *
     * `GET /api/containers/all` is every container this account can read, keyset-paged. So the
     * discovery half of a first pass — a listing per level, which is what a walk *is* — stops
     * existing: there is nothing to find out, only bodies to fetch for rows already in hand.
     *
     * Measured on the development instance, for an account that can read 9,649 of 58,663 containers:
     * twenty pages here against the ~1,273 the change feed would need from `since=0`, and against a
     * walk whose page count is the shape of the tree.
     *
     * Returns whether it worked. An instance that has never heard of the route answers 404 and this
     * says so rather than throwing, because the desktop app talks to whichever server it is pointed
     * at and that server may be older than it is — the caller falls back to the walk, which is still
     * here for {@link reconcileShares} in any case.
     */
    private async copyEverything(): Promise<boolean> {
        /*
         * **The listing and the copying run together**, which is the shape of this and not a tuning
         * knob bolted onto it.
         *
         * It used to be two halves in sequence: page the whole readable set into an array, then walk
         * that array fetching bodies. Both halves were correct and the join between them was the
         * complaint — "the containers showed no progress for a while". The first half copies nothing,
         * so the bar sat at zero for as long as the paging took (a second here, a minute and a half
         * on the hundred thousand containers this has to scale to), and then the second half started.
         *
         * Nothing needed them to be in sequence. A page is a set of containers whose bodies can be
         * fetched the moment it lands, and the cursor for the next page is in that same answer. So
         * the pager is a producer, the bodies are {@link bodyConcurrency} consumers, and the queue
         * between them is bounded — which is also what stops a hundred thousand rows being held in
         * memory at once, because the pager blocks when the consumers are behind.
         */
        const run: FirstCopyRun = {
            ids: [],
            queue: [],
            wake: new Signal(),
            listing: true,
            complete: false,
            watermark: undefined
        };

        const copy = (): Promise<void> => this.copyQueued(run.queue, run.wake, () => run.listing);

        /*
         * The pager is awaited alongside the consumers rather than before them, and whatever it does
         * — finish, give up on a server that has never heard of the route, or throw — it must first
         * say that no more chunks are coming or the consumers wait for ever.
         */
        const paging = this.pageFirstCopy(run).finally(() => {
            run.listing = false;
            run.wake.raise();
        });
        const consumers = Array.from({ length: bodyConcurrency }, () => copy());
        // `allSettled`, then rethrow: a pager that throws must not leave four consumers running
        // against a cancelled pass, and the caller still needs to hear about it.
        const settled = await Promise.allSettled([paging, ...consumers]);
        const failure = settled.find((result) => result.status === "rejected");
        if (failure && failure.status === "rejected") {
            throw failure.reason;
        }

        if (!run.complete || this.cancelled) {
            return false;
        }

        /*
         * **Every level is now known, and this is the only place that may say so.**
         *
         * A listing is answered from rows (ADR 0135), and the model refuses a level it has not seen
         * to its end — a rule that exists because a half-walked folder answering as a whole one reads
         * as a folder somebody emptied. Rows arriving from this route come from no listing at all, so
         * without this every folder in a fresh copy would refuse offline.
         *
         * It is true because the set is **closed**: the copy holds every container this account can
         * read, so it holds every child of every one of them. That is why it is said after the paging
         * completed rather than per page, and not at all if the pass was cancelled — a partial copy
         * making this claim is exactly the lie the rule was written to stop.
         */
        await this.options.levelsKnown?.(run.ids);

        if (run.watermark !== undefined) {
            this.options.store.setMeta(watermarkKey, String(run.watermark));
        }
        this.options.log.info(
            { containers: run.ids.length, watermark: run.watermark },
            "the local copy took everything it can read"
        );
        return true;
    }

    /**
     * The first copy's producer: pages `containerFirstCopy` into `run`'s queue in chunks, waiting
     * while the queue is full, until the route says it has ended, answers something that is not a
     * page, {@link maxCopyPages} pages have been read or the pass is cancelled. `run.complete` says
     * whether it ended completely.
     */
    private async pageFirstCopy(run: FirstCopyRun): Promise<void> {
        let after: string | undefined;
        for (let read = 0; read < maxCopyPages && !this.cancelled; read += 1) {
            // Back-pressure: the queue is the memory this holds, and the consumers empty it.
            while (run.queue.length >= queuedChunks && !this.cancelled) {
                await run.wake.wait();
            }
            if (this.cancelled) {
                return;
            }
            const answer = await this.live<FirstCopy>(
                url("containerFirstCopy", { ...(after !== undefined && { after }), limit: copyBatch })
            );
            /*
             * **Not just "did something come back".**
             *
             * `live` casts what it parsed; it does not check it. An instance that has never heard
             * of this route answers a 404 body, a proxy in the way answers its own page, and
             * either one cast to a `FirstCopy` has no `rows` — which threw out of the middle of
             * the pass and reported `failed` for a copy that should simply have walked instead.
             * The shape is the evidence that this is the route's answer, so it is what is checked.
             */
            if (!answer || !Array.isArray(answer.rows)) {
                return;
            }
            /*
             * **The watermark from the first page, and only the first.**
             *
             * Every page carries the clock as it stood when that page was read. Keeping the last
             * one would claim everything that changed while the copy was running; keeping the
             * first means those changes arrive on the next feed instead, which costs a
             * re-application of rows that are already upserts. See ADR 0103.
             */
            run.watermark ??= answer.now;
            this.rows(answer.rows);
            for (const row of answer.rows) {
                run.ids.push(row.id);
            }
            for (const chunk of inChunks(answer.rows)) {
                run.queue.push(chunk);
            }
            this.reportFirstCopyPage(answer);
            run.wake.raise();
            if (typeof answer.nextCursor !== "string") {
                // Anything that is not a cursor ends the paging, and only `null` — the shape the
                // route documents — is allowed to mean it ended *completely*.
                run.complete = answer.nextCursor === null;
                return;
            }
            after = answer.nextCursor;
        }
    }

    /**
     * Everything a chunk of containers is made of, in parallel.
     *
     * The four requests behind a chunk — its text projections, its blob listings, and a snapshot
     * batch for each kind of document — are independent of one another, and they were awaited one
     * after the next. Measured against the development instance's admin account (10,111 containers,
     * chunks of 100): 5.3s of texts, 0.5s of blob listings, 2.7s of content snapshots and 0.5s of
     * tree snapshots, which in sequence is 8.9 seconds per thousand containers — **112 a second**,
     * exactly the rate that was reported as too slow. In parallel the same thousand is 3.5s, and
     * with {@link bodyConcurrency} chunks of them in flight the whole copy runs at about **760 a
     * second**, at which point the server is the limit rather than this.
     */
    private async bodies(chunk: WalkedContainer[]): Promise<void> {
        const ids = chunk.map((container) => container.id);
        await Promise.all([this.texts(ids), this.blobs(ids), this.documents(chunk)]);
    }

    /**
     * Walks down from a set of containers, copying each and discovering the next level.
     *
     * A level of the tree at a time, in chunks that go out together. Breadth-first and level-parallel
     * rather than a worker pool over one queue: a level is naturally wide in any real tree, so the
     * concurrency is used without a shared frontier to synchronise, and the order stays the order
     * somebody would recognise — the top of their sidebar is copied first.
     *
     * Two callers, and they are the only two things that ever need a subtree rather than a change:
     * {@link initial}, for a copy that holds nothing, and {@link reconcileShares}, for a subtree that
     * has just become readable and whose rows no feed page could have carried.
     */
    private async walkFrom(roots: WalkedContainer[]): Promise<void> {
        const seen = new Set(roots.map((container) => container.id));
        this.report({ ...this.progressState, discovered: this.progressState.discovered + seen.size });

        let level = roots;
        while (level.length > 0 && !this.cancelled) {
            const next: WalkedContainer[] = [];
            // A hundred at a time, not twelve: the unit is now the **batch** rather than the number of
            // requests in flight, because a chunk of a hundred containers is four requests.
            for (let at = 0; at < level.length && !this.cancelled; at += CONTENTS_LIMIT) {
                const chunk = level.slice(at, at + CONTENTS_LIMIT);
                const found = await this.visit(chunk);
                this.report({ ...this.progressState, containers: this.progressState.containers + chunk.length });
                this.rows(found);
                for (const child of found) {
                    if (!seen.has(child.id)) {
                        seen.add(child.id);
                        next.push(child);
                    }
                }
                this.report({ ...this.progressState, discovered: seen.size });
            }
            level = next;
        }
    }

    /**
     * A **chunk** of containers, and the children they named (ADR 0132).
     *
     * Four requests for up to a hundred containers, where this was four requests *each*. The four go
     * out together — they are independent, and the pacing gate is what decides how fast they actually
     * leave — and each one writes its parts into the copy under the **per-container** URLs the shell
     * asks with, exactly as {@link rows} has always done with the rows a listing carried. Nothing
     * reads a batch URL back out, which is why `store/offline.ts` classifies all four `server`.
     *
     * The arithmetic that motivated it: 58,595 containers at four requests each is ~235,000 requests
     * for one pass of "Everything", which at the default read budget is nine minutes of sustained
     * four-hundred-a-second against an instance somebody else is using. It is now a little over two
     * thousand, and the per-container work on the server is unchanged — what went away is the round
     * trip around each one, which over a tunnel or a VPN is nearly all of the elapsed time.
     */
    private async visit(chunk: WalkedContainer[]): Promise<WalkedContainer[]> {
        this.reportCurrent(chunk);
        const [children] = await Promise.all([
            this.children(chunk.map((container) => container.id)),
            // The §5 projection, which is also what the offline index reads (ADR 0041). It is the one
            // request here a plugin service answers, and `toText` is defined not to fetch upstream.
            this.texts(chunk.map((container) => container.id)),
            this.blobs(chunk.map((container) => container.id)),
            this.documents(chunk)
        ]);
        return children;
    }

    /**
     * The text projections for a chunk, written under the URL each container's own route has.
     *
     * Freshness is decided **before** asking, per container, so the resumption story {@link fetch}
     * gives a single body survives batching: a pass that stopped half way still skips what the copy
     * holds, and only the ids that actually need fetching go into the request.
     */
    private async texts(ids: string[]): Promise<void> {
        const wanted = ids.filter((id) => !this.isFresh(url("containerText", { id })));
        if (wanted.length === 0) {
            return;
        }
        const answer = await this.batch<{ items: ({ id: string } & Record<string, unknown>)[] }>(
            url("containerTexts", { ids: wanted.join(",") })
        );
        for (const item of answer?.items ?? []) {
            const { id, ...text } = item;
            this.options.keep(url("containerText", { id }), "application/json", Buffer.from(JSON.stringify(text)));
        }
    }

    /**
     * The blobs a chunk of containers reference, and then their bytes.
     *
     * **The fallback rather than the path, since ADR 0103.** Files ride the socket now, pushed with
     * the rows they belong to and fetched a few at a time; this is what fills a copy against a server
     * too old to push them, and against a machine that has not had a socket up long enough. It costs
     * nothing when the socket did the work — {@link fetch} skips what the copy already holds and is
     * still fresh — so the two do not race, they cover for each other.
     *
     * The **listing** batches and the bytes cannot: a blob body is the thing itself, asked for by the
     * same URL the shell builds (`lib/blobs.ts`), `containerId` and all — the store is keyed by path
     * *and* query, so a copy fetched under any other URL is a row nothing will read. Almost every
     * container references none, which is exactly why asking one at a time was waste.
     */
    private async blobs(ids: string[]): Promise<void> {
        const wanted = ids.filter((id) => !this.isFresh(url("containerBlobs", { id })));
        const listings = new Map<string, BlobRow[]>();
        for (const id of ids) {
            const held = wanted.includes(id) ? undefined : this.options.held(url("containerBlobs", { id }));
            if (held) {
                listings.set(id, this.parse<BlobRow[]>(held.body) ?? []);
            }
        }
        if (wanted.length > 0) {
            const answer = await this.batch<{ items: { id: string; blobs: BlobRow[] }[] }>(
                url("containerBlobsBatch", { ids: wanted.join(",") })
            );
            for (const item of answer?.items ?? []) {
                this.options.keep(
                    url("containerBlobs", { id: item.id }),
                    "application/json",
                    Buffer.from(JSON.stringify(item.blobs))
                );
                listings.set(item.id, item.blobs);
            }
        }
        /*
         * The bytes, {@link concurrency} at a time.
         *
         * This is the one place the chunk being a hundred containers rather than twelve would have
         * made things *worse*: twelve containers' blobs used to be fetched in parallel, and a plain
         * loop over the chunk would serialise every byte of a folder full of files behind the one
         * before it. So the parallelism moves here, where it is now the only thing that needs it.
         */
        const bytes = [...listings].flatMap(([id, rows]) => rows.map((blob) => ({ id, blob })));
        for (let at = 0; at < bytes.length && !this.cancelled; at += concurrency) {
            await Promise.all(
                bytes.slice(at, at + concurrency).map(async ({ id, blob }) => {
                    const answer = await this.fetch(url("blobContent", { id: blob.id }, { containerId: id }));
                    if (answer) {
                        // Added to the count as it stands *now*, never to one read before the await:
                        // a dozen of these run at once and every one of them would then write back a
                        // total that predates the other eleven.
                        this.report({ ...this.progressState, bytes: this.progressState.bytes + answer.body.length });
                    }
                    /*
                     * And what the bytes are a copy *of*, which is a separate route and was never
                     * walked. An attachment card asks this to draw a mirrored file as the container it
                     * came from, so with no server every card in a mail became "Request failed with
                     * 503" — on a machine that had just finished copying the mail, the blob and the
                     * container it names. Small (one id or `null`), asked with `lib/blobs.ts`'s URL.
                     */
                    await this.fetch(url("blobSource", { id: blob.id }, { containerId: id }));
                })
            );
        }
    }

    /**
     * The rows a listing already carried, kept under the URLs a client would ask for them by.
     *
     * `/api/containers/:id` answers with `containerSchema` and a listing's items *are*
     * `containerSchema`, so this is the platform's own answer for that container — delivered in
     * somebody else's response. It is a quarter of the walk's requests, not made.
     */
    private rows(containers: WalkedContainer[]): void {
        for (const container of containers) {
            const path = url("container", { id: container.id });
            const body = Buffer.from(JSON.stringify(container));
            /*
             * Written whenever it has **changed**, not only when it is absent.
             *
             * This was `if (held) continue`, which is the right instinct — a write costs a seal and
             * a row rewrite — applied to the wrong question. The listing above is fetched afresh
             * every pass, so the bytes in hand are the server's current answer for this container;
             * skipping on "we have something" meant a container renamed, retyped or moved on
             * another machine kept its old row here for as long as the copy lived, and offline the
             * sidebar drew the old title. Comparing costs nothing extra: `held` is already being
             * called, and it is the unseal that is expensive.
             */
            const held = this.options.held(path);
            if (held?.body.equals(body)) {
                continue;
            }
            this.options.keep(path, "application/json", body);
        }
    }

    /**
     * A page of children for every parent in the chunk, and the rest of the pages for the few that
     * have them.
     *
     * **Always the server, never the copy first**, which is the rule {@link listing} exists to state:
     * a listing read out of the copy makes the walk blind to anything created elsewhere since, so the
     * frontier of the tree stops moving and the pass reports `done` with a full bar. The copy is still
     * the *fallback* when the batch does not land, per parent, for the same reason it is there for a
     * single listing — a pass that loses the network half way keeps walking.
     *
     * `limit` is the shell's page size, so the pages this writes are the rows the sidebar reads
     * (ADR 0041, 0107). A parent with more children than fit is paged individually afterwards: that
     * is the long tail, and it is short.
     */
    private async children(parents: string[]): Promise<WalkedContainer[]> {
        const all: WalkedContainer[] = [];
        const answer = await this.batch<{ items: ({ id: string } & ContainerPage)[] }>(
            url("containerChildrenBatch", { parents: parents.join(","), limit: pageSize })
        );
        const pages = new Map((answer?.items ?? []).map((item) => [item.id, item]));
        for (const id of parents) {
            if (this.cancelled) {
                return all;
            }
            const first = pages.get(id);
            if (!first) {
                // The batch did not carry this parent. Either the server left it out — deleted, or an
                // ACL that does not reach here, which is an answer — or the request never landed, in
                // which case the copy stands in exactly as it does for a single listing.
                const held = answer
                    ? undefined
                    : this.parse<ContainerPage>(
                          this.options.held(url("containerChildren", { id }, { limit: pageSize }))?.body ??
                              Buffer.alloc(0)
                      );
                all.push(...(held?.items ?? []));
                continue;
            }
            const page = { items: first.items, nextCursor: first.nextCursor };
            this.options.keep(
                url("containerChildren", { id }, { limit: pageSize }),
                "application/json",
                Buffer.from(JSON.stringify(page))
            );
            all.push(...page.items);
            if (page.nextCursor) {
                all.push(...(await this.remainingChildren(id, page.nextCursor)));
            }
        }
        return all;
    }

    /**
     * The pages after the first, for a parent wide enough to have them.
     *
     * One request each, and that is right: a parent with more than {@link pageSize} children is rare,
     * and batching *cursors* across parents would make an answer's size depend on which parents
     * happened to be asked together — the property the batch route exists to remove.
     */
    private async remainingChildren(id: string, from: string): Promise<WalkedContainer[]> {
        const all: WalkedContainer[] = [];
        let after: string | undefined = from;
        // Every page, which is the half of "Everything" the cache cannot get by being used: a page
        // nobody has ever scrolled to is a page nothing has ever fetched.
        for (let guard = 0; guard < 1000 && !this.cancelled; guard += 1) {
            const page: ContainerPage | undefined = await this.listing<ContainerPage>(
                url("containerChildren", { id }, { limit: pageSize, after })
            );
            if (!page) {
                return all;
            }
            all.push(...page.items);
            if (!page.nextCursor) {
                return all;
            }
            after = page.nextCursor;
        }
        return all;
    }

    /**
     * The documents a chunk of containers has, into the peer rather than into the cache.
     *
     * Both kinds: `content` is what a type's own view renders and `tree` is the hierarchy a directory
     * holds. A container the server says is a leaf has no tree document, so it is not asked for.
     *
     * **A document this peer already holds is not asked for again** (ADR 0103), and that one filter is
     * most of what a pass used to cost. Measured on the development instance: 54,812 live containers,
     * of which **563** have a document at all. Every pass asked for a snapshot of every one of them —
     * about eighty thousand requests, each answered by the server loading a Loro document out of
     * Postgres and exporting it — to find the handful that had anything in them. A container the peer
     * holds is now brought up to date by the change feed, which names the documents that actually
     * moved; a full pass still fetches everything the peer is *missing*, which is what makes a first
     * copy work and what repairs one that lost a document.
     *
     * The batch is where the first copy is won, because on a first copy the peer holds nothing and
     * that filter passes everything.
     */
    private async documents(chunk: WalkedContainer[]): Promise<void> {
        const documents = this.options.documents;
        if (!documents) {
            return;
        }
        // Both kinds at once: they are two independent requests over the same chunk, and a
        // directory-heavy instance pays for both of them on every batch.
        await Promise.all(
            (["content", "tree"] as const).map(async (kind) => {
                const wanted: string[] = [];
                for (const container of chunk) {
                    if (kind === "tree" && container.hasChildren === false) {
                        continue;
                    }
                    if (documents.has(container.id, kind)) {
                        this.report({ ...this.progressState, skipped: this.progressState.skipped + 1 });
                        continue;
                    }
                    wanted.push(container.id);
                }
                await this.snapshots(wanted, kind);
            })
        );
    }

    /**
     * Snapshots for as many containers as the server will answer for at once.
     *
     * The route answers **what fits in its byte budget** and names the rest in `remaining`, so this
     * loops until the list is empty — a folder of long documents degrades towards one-per-request
     * rather than producing a body nothing can hold, which is the whole reason the budget is there.
     * `remaining` is not a refusal, and treating it as one would copy part of a workspace while
     * reporting that it had copied all of it.
     */
    private async snapshots(ids: string[], kind: "content" | "tree"): Promise<void> {
        const documents = this.options.documents;
        let asking = ids;
        // Bounded for the same reason every loop here is: a server that answered `remaining` without
        // ever shortening it would otherwise spin for ever.
        for (let guard = 0; documents && asking.length > 0 && guard < 1000 && !this.cancelled; guard += 1) {
            const answer = await this.request(url("containerCrdtBatch", { ids: asking.join(","), kind }), false);
            if (!answer) {
                return;
            }
            if (answer.status !== 200) {
                /*
                 * **Said out loud, once, rather than swallowed.**
                 *
                 * This was a bare `continue`, and it hid the whole bug: the route wanted a plugin
                 * service token, the walk carries the window's user bearer, and so every document
                 * request on the instance was answered `401 Invalid service token` while the pass
                 * reported itself finished. A copy that cannot fetch documents is a copy that opens
                 * blank, and that is worth a line in the log even though the walk carries on — the
                 * rows, listings and projections it is collecting are still worth having.
                 */
                if (!this.saidRefused) {
                    this.saidRefused = true;
                    this.options.log.warn(
                        { kind, status: answer.status },
                        "the server will not give this copy its documents; containers will open empty offline"
                    );
                }
                return;
            }
            const page = this.parse<{ items: { id: string; snapshot?: string }[]; remaining?: string[] }>(answer.body);
            if (!page) {
                return;
            }
            for (const item of page.items) {
                try {
                    // An empty snapshot is the ordinary answer for a container with no document of
                    // that kind, and applying nothing is not copying something.
                    if (item.snapshot && documents.apply(item.id, kind, Buffer.from(item.snapshot, "base64"))) {
                        this.report({ ...this.progressState, documents: this.progressState.documents + 1 });
                    }
                } catch (error) {
                    this.options.log.debug({ err: error, id: item.id, kind }, "a snapshot could not be applied");
                }
            }
            const remaining = page.remaining ?? [];
            // A server that hands back everything it was asked for has made no progress; stopping is
            // better than looping on it.
            if (remaining.length >= asking.length) {
                return;
            }
            asking = remaining;
        }
    }

    // --- the plumbing -----------------------------------------------------------------------------

    /**
     * Whether the copy already holds this body and it is young enough to keep.
     *
     * The same rule {@link fetch} applies to a single body, hoisted so that a batch can apply it
     * **before** asking — which is what keeps resumption working now that the request covers a
     * hundred containers. Without it a pass that stopped half way would re-download everything it had
     * already got, because one member of the chunk was missing.
     */
    private isFresh(path: string): boolean {
        const held = this.options.held(path);
        if (!held || Date.now() - held.fetchedAt >= freshFor) {
            return false;
        }
        this.report({ ...this.progressState, skipped: this.progressState.skipped + 1 });
        return true;
    }

    /**
     * A batched read: always to the server, and **never kept under its own URL**.
     *
     * Nothing ever asks for a batch URL again — the shell asks per container — so storing the answer
     * would be bytes written for no reader, under a key `store/offline.ts` classifies `server`. What
     * is kept is what the caller pulls out of it, written under the per-container URLs the shell does
     * ask with.
     *
     * `undefined` means the request did not land or the server refused it, which each caller reads as
     * its own kind of nothing — the children read falls back to the copy, the body reads do not.
     */
    private async batch<T>(path: string): Promise<T | undefined> {
        const answer = await this.request(path, false);
        return answer?.status === 200 ? this.parse<T>(answer.body) : undefined;
    }

    /** A fetch whose body is parsed, or undefined if there was nothing to parse. */
    private async json<T>(path: string): Promise<T | undefined> {
        const answer = await this.fetch(path);
        return answer && this.parse<T>(answer.body);
    }

    /**
     * A question that must reach the server, whose answer is never kept.
     *
     * The change feed is the one thing here that a cached copy of is worse than no copy at all: it
     * says what has happened since a watermark, and a *held* answer to that question is not a stale
     * version of it, it is a lie with the right shape. {@link json} goes through {@link fetch}, which
     * answers out of the copy for anything fetched in the last day — so the feed would have been read
     * from disk on every launch where the watermark had not moved, which is exactly the launch on
     * which the watermark not moving is the thing being checked.
     */
    private async live<T>(path: string): Promise<T | undefined> {
        const answer = await this.request(path, false);
        return answer?.status === 200 ? this.parse<T>(answer.body) : undefined;
    }

    private parse<T>(body: Buffer): T | undefined {
        try {
            return JSON.parse(body.toString("utf8")) as T;
        } catch {
            return undefined;
        }
    }

    /**
     * A fetch for the answers that say **what exists**, which always goes to the server.
     *
     * The roots and the children listings, and nothing else. {@link fetch} below trusts a held copy
     * for a day, which is right for a body — a projection, a blob, a container row — because the
     * worst it costs is a day-old version of something the walk already knows about. Applied to a
     * *listing* the same rule makes the walk blind: the frontier of the tree is read out of the copy,
     * so a container created anywhere else since that page was last fetched is not in it, is
     * therefore never visited, and never has its row, its text, its blobs or its document copied.
     * The pass reports `done` with a full bar, the settings line's item count does not move, and the
     * new page opens blank offline while opening perfectly well online — which is precisely the
     * shape of the bug reported on 2026-09-01. The copy was not stale for the six hours between
     * passes; it was stale for the twenty-four the listing stayed "fresh".
     *
     * Discovery is one request per container per pass and it is the one the walk cannot economise on.
     *
     * **The copy is still the fallback, and only as a fallback.** A pass that loses the network half
     * way, or meets a 5xx or a rate limit it has already waited out, reads the held page and carries
     * on walking — otherwise a pass with no server stops at the root and the resumption story from
     * {@link fetch} is lost. A 403 or a 404 is not a fallback: that is the server saying this is gone
     * or not ours, and answering it out of the copy would keep a deleted subtree alive here for ever.
     */
    private async listing<T>(path: string): Promise<T | undefined> {
        const answer = await this.request(path);
        if (answer?.status === 200) {
            return this.parse<T>(answer.body);
        }
        // A 4xx is the server answering *about this page*, and it is taken at its word. A 429 is not
        // — `request` has already waited the window out once — and neither is a 5xx or a request that
        // never landed at all; those are the network, and the copy stands in for them below.
        if (answer && answer.status !== 429 && answer.status < 500) {
            return undefined;
        }
        const held = this.options.held(path);
        // Not counted as a skip: the request was made and is in `requests`, and `skipped` means the
        // copy saved a request rather than stood in for one that failed.
        return held && this.parse<T>(held.body);
    }

    /**
     * A fetch for a **body** — a projection, a blob listing, a blob — that skips what the copy already
     * holds and is still fresh, and **answers from it** rather than answering nothing.
     *
     * The difference is the whole of resumption. A pass that stopped half way left the top of the
     * tree held and fresh, so the next pass skips re-downloading it. Reading the held body costs one
     * unseal and keeps the walk complete.
     *
     * **Not for a listing.** This used to answer the roots and the children too, and that is what
     * made the walk blind to anything new: see {@link listing}.
     */
    private async fetch(path: string): Promise<{ status: number; body: Buffer } | undefined> {
        const held = this.options.held(path);
        if (held && Date.now() - held.fetchedAt < freshFor) {
            this.report({ ...this.progressState, skipped: this.progressState.skipped + 1 });
            return { status: 200, body: held.body };
        }
        const answer = await this.request(path);
        // A 403 or a 404 is an ordinary answer to a walk: an ACL that does not reach here, or a
        // container deleted between being listed and being asked for. Either way there is no page to
        // parse, and the callers of this read "nothing" rather than having to check a status.
        return answer?.status === 200 ? answer : undefined;
    }

    /**
     * A fetch that always goes to the server, paced and backing off when told to.
     *
     * **Hands back what the server said, refusal and all.** It used to answer `undefined` for anything
     * that was not a 200, which reads well at the two call sites that only want a body and hid the
     * only evidence of the bug at the third: every snapshot request was answered `401` and arrived
     * here as an indistinguishable "nothing". Whether a status is worth acting on is the caller's
     * question, and {@link fetch} above is where the "not 200 means nothing" rule now lives.
     */
    private async request(path: string, keep = true): Promise<{ status: number; body: Buffer } | undefined> {
        await this.pace();
        const answer = await this.attempt(path, keep);
        if (answer === "unanswered") {
            return undefined;
        }
        this.spent(answer);
        this.report({ ...this.progressState, requests: this.progressState.requests + 1 });
        if (!answer) {
            // No bearer, no server, or the policy turned off underneath us. Not a failure and not
            // something the person watching did — the next tick finds the door open. Naming it is
            // the difference between a panel that explains itself and one that says "paused".
            this.stop("Waiting until the app has a signed-in window to copy through.");
            return undefined;
        }
        if (answer.status === 429) {
            const wait = this.retryAfter(answer);
            this.options.log.info({ path, wait }, "the local copy is waiting out a rate limit");
            await this.sleep(wait);
            if (this.cancelled) {
                return undefined;
            }
            await this.pace();
            const again = await this.attempt(path, keep);
            if (again === "unanswered") {
                return undefined;
            }
            this.spent(again);
            this.report({ ...this.progressState, requests: this.progressState.requests + 1 });
            return again;
        }
        return answer;
    }

    /**
     * One request, asked again with a backoff when **nothing** comes back.
     *
     * A thrown fetch — a deadline, a reset, a network that blinked — is not an answer, so it is not the
     * server refusing and not a reason to fail the pass. It is tried {@link unansweredBackoffMs} more
     * times; after that the pass stands down with a reason and keeps what it has, and the next tick
     * resumes it. `"unanswered"` is that stand-down, already reported.
     */
    private async attempt(path: string, keep: boolean): Promise<WarmedAnswer | undefined | "unanswered"> {
        for (let retry = 0; ; retry += 1) {
            try {
                return keep ? await this.options.warm(path) : await this.options.peek(path);
            } catch (error) {
                const wait = unansweredBackoffMs[retry];
                if (wait === undefined || this.cancelled) {
                    this.options.log.warn(
                        { err: error, path: path.split("?", 1)[0], attempts: retry + 1 },
                        "the server did not answer the local copy; standing down until the next pass"
                    );
                    this.stop("The server did not answer in time. The copy carries on from here shortly.");
                    return "unanswered";
                }
                this.options.log.info(
                    { err: error, path: path.split("?", 1)[0], retry: retry + 1, wait },
                    "a request of the local copy got no answer; asking again"
                );
                await this.sleep(wait);
                if (this.cancelled) {
                    return "unanswered";
                }
            }
        }
    }

    /** Remembers what the server said is left, which is what the pacing below spends. */
    private spent(answer: { rate?: { limit: number; remaining: number; resetSeconds: number } } | undefined): void {
        if (answer?.rate) {
            this.budget = {
                limit: answer.rate.limit,
                remaining: answer.rate.remaining,
                resetAt: Date.now() + answer.rate.resetSeconds * 1000
            };
            return;
        }
        // No headers on this answer: keep counting down from the last one that had them, so a
        // server that reports intermittently is still paced rather than treated as unlimited.
        if (this.budget) {
            this.budget = { ...this.budget, remaining: this.budget.remaining - 1 };
        }
    }

    /**
     * How long to wait after being refused, in order of how much the server told us.
     *
     * `x-ratelimit-reset` is on the 429 as well as on every other answer, so the usual case is
     * exact. The body is looked at next because the platform's own error shape has carried a hint
     * before now, and a flat minute is the last resort.
     */
    private retryAfter(answer: { body: Buffer; rate?: { resetSeconds: number } }): number {
        if (answer.rate && answer.rate.resetSeconds > 0 && answer.rate.resetSeconds < 3600) {
            return Math.ceil(answer.rate.resetSeconds * 1000);
        }
        try {
            const parsed = JSON.parse(answer.body.toString("utf8")) as { retryAfter?: number; expiresIn?: number };
            const seconds = parsed.retryAfter ?? parsed.expiresIn;
            if (typeof seconds === "number" && seconds > 0 && seconds < 3600) {
                return Math.ceil(seconds * 1000);
            }
        } catch {
            // Not the shape we hoped for, which is fine: the fallback is the point of having one.
        }
        return defaultBackoffMs;
    }

    /**
     * The gate every request passes through: spend the budget, then wait for the next one.
     *
     * Two rules and nothing else. While the server says there is more than the reserve left, go —
     * separated by {@link Backfill.gap}, which is the server's own stated rate, or
     * {@link burstPerSecond} if it has stated nothing. When the reserve is reached, sleep until the
     * window turns over and start again. That is what makes the copy as fast as the instance allows
     * and no faster, with the size of the instance and the operator's `API_READ_RATE_LIMIT` as the
     * only inputs.
     */
    /**
     * The gap to leave between requests, which is **the server's own stated rate** when it states one.
     *
     * `x-ratelimit-limit` is a budget per window and this platform's window is a minute, so a limit of
     * 30,000 is five hundred a second and the walk goes at five hundred a second. That is what "as
     * fast as the server says it may go" has always claimed and did not do: a constant capped it at
     * fifty however generous the instance was, so raising `API_READ_RATE_LIMIT` did nothing here and
     * the copy stayed slow for a reason no operator could see or change.
     *
     * Two guards on trusting a header. {@link maxPerSecond} is the ceiling whatever it says — a proxy
     * that rewrites headers, or a deployment whose window is not a minute, then costs a burst rather
     * than an outage. And with no header at all it falls back to {@link burstPerSecond}, which is the
     * conservative number for a server that has told us nothing.
     */
    private gap(): number {
        if (!this.budget) {
            return this.unstatedGapMs;
        }
        // The server's rate, not the faster of the two: a limit is an instruction, and an instance
        // that keeps a small one is asking to be walked slowly. It is the same throughput either way
        // — at fifty a second against six hundred a minute the walk spent its budget in twelve
        // seconds and slept for the other forty-eight — and this is the version without the sawtooth.
        const perSecond = Math.min(maxPerSecond, Math.max(1, this.budget.limit / 60));
        return 1000 / perSecond;
    }

    private async pace(): Promise<void> {
        while (!this.cancelled && this.budget && this.budget.remaining <= reserveFor(this.budget.limit)) {
            const wait = Math.max(1000, this.budget.resetAt - Date.now());
            this.options.log.debug({ wait, remaining: this.budget.remaining }, "the local copy is out of budget");
            // Said out loud rather than looking like a stall: this is the one thing the walk does
            // that takes a visible minute and has nothing wrong with it.
            this.report({
                ...this.progressState,
                state: "waiting",
                resumesAt: new Date(Date.now() + wait).toISOString(),
                message: "Waiting for this server's rate limit to reset."
            });
            await this.sleep(wait);
            // The window has turned over; the next answer says by how much.
            this.budget = undefined;
        }
        if (this.progressState.state === "waiting" && !this.cancelled) {
            const moving = { ...this.progressState, state: "running" as const };
            delete moving.resumesAt;
            delete moving.message;
            this.report(moving);
        }
        const wait = this.gap() - (Date.now() - this.lastRequestAt);
        if (wait > 0) {
            await this.sleep(wait);
        }
        this.lastRequestAt = Date.now();
        if (this.budget) {
            // Counted out here as well as in, because six of these are in flight at once and the
            // answers that would correct it have not come back yet.
            this.budget = { ...this.budget, remaining: this.budget.remaining - 1 };
        }
    }

    private report(progress: BackfillProgress): void {
        this.progressState = progress;
        this.options.onProgress?.(progress);
    }
}
