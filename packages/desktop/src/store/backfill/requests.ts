import type { WarmedResponse as WarmedAnswer } from "../../origin.js";
import type { BackfillOptions, BackfillProgress } from "../backfill.js";

/**
 * Every request the "Everything" walk makes, and the pace it makes them at (ADR 0041).
 *
 * A module of its own because it is the walk's one conversation with the server, and none of it
 * depends on *what* is being walked: the gate that spends the server's stated budget, the wait on a
 * `429`, the retries when nothing came back, and the three kinds of read — a body that the copy may
 * answer, a listing that must reach the server, and a live question whose answer is never kept. The
 * walk in `backfill.ts` decides what to ask; this decides how and when it goes out.
 */

/**
 * What the request plumbing and the parts copier need of the pass they run in.
 *
 * `Backfill` owns the pass — whether it has been stopped, and the progress it reports — and hands
 * this view of it to its collaborators, so there is one `cancelled` and one progress whoever reads it.
 */
export interface WalkPass {
    /** Whether the pass has been stopped. Read live, before every step that would go on. */
    cancelled(): boolean;
    /** Ends the pass with a reason, as `Backfill.stop` does. */
    stop(reason: string): void;
    /** The progress as it stands now. */
    progress(): BackfillProgress;
    /** Replaces the progress and tells whoever is listening. */
    report(progress: BackfillProgress): void;
}

/**
 * How fast to go against a server that has **not said** what it will take.
 *
 * Not politeness — the reserve is what does that — but a floor under the gap between requests, so a
 * server sending no rate-limit headers at all is walked briskly rather than flooded. When a server
 * does state a limit, {@link WalkRequests.gap} spends that instead: this number used to apply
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

/** A body parsed as JSON, or `undefined` when it is not JSON at all. */
export function parse<T>(body: Buffer): T | undefined {
    try {
        return JSON.parse(body.toString("utf8")) as T;
    } catch {
        return undefined;
    }
}

/**
 * The walk's requests: paced against the budget the server states, waiting out a `429`, asking
 * again when nothing came back, and counting each one into the pass's progress.
 */
export class WalkRequests {
    /** The gap to leave between requests when the server has said nothing about its budget. */
    private readonly unstatedGapMs: number;
    private readonly sleep: (ms: number) => Promise<void>;
    private lastRequestAt = 0;
    /** What the server last said was left of this caller's minute, and when the minute turns over. */
    private budget: { limit: number; remaining: number; resetAt: number } | undefined;

    constructor(
        private readonly options: BackfillOptions,
        private readonly pass: WalkPass
    ) {
        this.unstatedGapMs = 1000 / (options.burstPerSecond ?? burstPerSecond);
        this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms).unref?.()));
    }

    /**
     * Whether the copy already holds this body and it is young enough to keep.
     *
     * The same rule {@link fetch} applies to a single body, hoisted so that a batch can apply it
     * **before** asking — which is what keeps resumption working now that the request covers a
     * hundred containers. Without it a pass that stopped half way would re-download everything it had
     * already got, because one member of the chunk was missing.
     */
    isFresh(path: string): boolean {
        const held = this.options.held(path);
        if (!held || Date.now() - held.fetchedAt >= freshFor) {
            return false;
        }
        this.pass.report({ ...this.pass.progress(), skipped: this.pass.progress().skipped + 1 });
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
    async batch<T>(path: string): Promise<T | undefined> {
        // The same read as {@link live}'s: to the server, and nothing kept.
        return this.live<T>(path);
    }

    /**
     * A question that must reach the server, whose answer is never kept.
     *
     * The change feed is the one thing here that a cached copy of is worse than no copy at all: it
     * says what has happened since a watermark, and a *held* answer to that question is not a stale
     * version of it, it is a lie with the right shape. An ordinary read goes through {@link fetch}, which
     * answers out of the copy for anything fetched in the last day — so the feed would have been read
     * from disk on every launch where the watermark had not moved, which is exactly the launch on
     * which the watermark not moving is the thing being checked.
     */
    async live<T>(path: string): Promise<T | undefined> {
        const answer = await this.request(path, false);
        return answer?.status === 200 ? parse<T>(answer.body) : undefined;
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
    async listing<T>(path: string): Promise<T | undefined> {
        const answer = await this.request(path);
        if (answer?.status === 200) {
            return parse<T>(answer.body);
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
        return held && parse<T>(held.body);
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
    async fetch(path: string): Promise<{ status: number; body: Buffer } | undefined> {
        const held = this.options.held(path);
        if (held && Date.now() - held.fetchedAt < freshFor) {
            this.pass.report({ ...this.pass.progress(), skipped: this.pass.progress().skipped + 1 });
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
    async request(path: string, keep = true): Promise<{ status: number; body: Buffer } | undefined> {
        await this.pace();
        const answer = await this.attempt(path, keep);
        if (answer === "unanswered") {
            return undefined;
        }
        this.spent(answer);
        this.pass.report({ ...this.pass.progress(), requests: this.pass.progress().requests + 1 });
        if (!answer) {
            // No bearer, no server, or the policy turned off underneath us. Not a failure and not
            // something the person watching did — the next tick finds the door open. Naming it is
            // the difference between a panel that explains itself and one that says "paused".
            this.pass.stop("Waiting until the app has a signed-in window to copy through.");
            return undefined;
        }
        if (answer.status === 429) {
            const wait = this.retryAfter(answer);
            this.options.log.info({ path, wait }, "the local copy is waiting out a rate limit");
            await this.sleep(wait);
            if (this.pass.cancelled()) {
                return undefined;
            }
            await this.pace();
            const again = await this.attempt(path, keep);
            if (again === "unanswered") {
                return undefined;
            }
            this.spent(again);
            this.pass.report({ ...this.pass.progress(), requests: this.pass.progress().requests + 1 });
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
                if (wait === undefined || this.pass.cancelled()) {
                    this.options.log.warn(
                        { err: error, path: path.split("?", 1)[0], attempts: retry + 1 },
                        "the server did not answer the local copy; standing down until the next pass"
                    );
                    this.pass.stop("The server did not answer in time. The copy carries on from here shortly.");
                    return "unanswered";
                }
                this.options.log.info(
                    { err: error, path: path.split("?", 1)[0], retry: retry + 1, wait },
                    "a request of the local copy got no answer; asking again"
                );
                await this.sleep(wait);
                if (this.pass.cancelled()) {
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

    /**
     * The gate every request passes through: spend the budget, then wait for the next one.
     *
     * Two rules and nothing else. While the server says there is more than the reserve left, go —
     * separated by {@link WalkRequests.gap}, which is the server's own stated rate, or
     * {@link burstPerSecond} if it has stated nothing. When the reserve is reached, sleep until the
     * window turns over and start again. That is what makes the copy as fast as the instance allows
     * and no faster, with the size of the instance and the operator's `API_READ_RATE_LIMIT` as the
     * only inputs.
     */
    private async pace(): Promise<void> {
        while (!this.pass.cancelled() && this.budget && this.budget.remaining <= reserveFor(this.budget.limit)) {
            const wait = Math.max(1000, this.budget.resetAt - Date.now());
            this.options.log.debug({ wait, remaining: this.budget.remaining }, "the local copy is out of budget");
            // Said out loud rather than looking like a stall: this is the one thing the walk does
            // that takes a visible minute and has nothing wrong with it.
            this.pass.report({
                ...this.pass.progress(),
                state: "waiting",
                resumesAt: new Date(Date.now() + wait).toISOString(),
                message: "Waiting for this server's rate limit to reset."
            });
            await this.sleep(wait);
            // The window has turned over; the next answer says by how much.
            this.budget = undefined;
        }
        if (this.pass.progress().state === "waiting" && !this.pass.cancelled()) {
            const moving = { ...this.pass.progress(), state: "running" as const };
            delete moving.resumesAt;
            delete moving.message;
            this.pass.report(moving);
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
}
