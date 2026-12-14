import type { Logger } from "../logger.js";

/**
 * What a reconnect asks about access, because nothing pushed it (ADR 0103).
 *
 * ### The gap
 *
 * A move or a withdrawn share is pushed to the readers who lose the container as `unreadable`, and
 * `PermissionRefresh.withdraw` forgets it. That reaches a machine that is **listening**. One that was
 * closed, asleep or offline when the share was withdrawn is never told: the change feed reports only
 * what was destroyed (ADR 0103), and a revoke destroys nothing. The walk's share reconcile noticed a
 * withdrawn share, but only by its id — never a document moved out of a shared folder — and only in
 * "Everything", at most every six hours.
 *
 * ### What this does
 *
 * On a connection being welcomed, in every mode — and at the end of a walk pass while
 * there is no socket, which is the only time a machine behind a proxy that refuses WebSockets reaches
 * the server at all: the share reconcile, and then every held row this account does not own is asked
 * about through the same batched, ACL-filtered read the permission refresh uses. What the answer
 * carries is written back; what it leaves out is forgotten, and the windows are told; a request that
 * fails forgets nothing.
 *
 * ### What it costs, and why that is acceptable
 *
 * One request for the share list, plus one batch read per hundred held rows that somebody else owns —
 * for a person with a shared folder of five thousand documents, fifty requests, spent from the same
 * read budget the window uses. An account's own rows are never asked about, and they are nearly
 * always most of a copy. It runs **at most once per connection and at most every
 * {@link defaultIntervalMs}**, so a flapping network that reconnects every few seconds costs one
 * sweep, not one per reconnect — and a connection inside the interval is owed one sweep when it ends,
 * not none, because a revoke made during the blip is pushed to nobody. That is the price of a revoke made while this machine was away not
 * staying readable on it indefinitely, and it is paid only when the machine comes back, which is
 * exactly when such a revoke can have happened unseen.
 *
 * ### And, rarely, this account's own rows
 *
 * A deletion is announced — pushed while listening, and since 2026-10-02 a tombstone on the change
 * feed for a machine that was not. Before that date a hard delete left nothing behind, so an own row
 * the server destroyed while this machine was closed stayed in the copy for good: nothing would ever
 * mention it again, and the windows read the copy. That is what kept a RocketChat draft drawn as
 * "Sending…" in one desktop app for seven weeks (2026-11-10) — the message had gone, the service had
 * deleted the draft, and the server answered 404 for it while the copy went on listing it.
 *
 * So own rows are asked about too, through the same read, but **at most every
 * {@link defaultOwnIntervalMs}** and with the time kept across launches: they are most of a copy, and
 * the feed is right about them nearly always. The first connection after this shipped runs it at
 * once, which is what clears what the tombstone-less weeks left behind. A container the outbox still
 * has anything for is not asked about: a create made here that has not gone, or one the server
 * refused, is answered "not there" and is the only copy of what somebody wrote. A delete that failed
 * does not shield one — it was meant to go, and a "not there" agrees with it.
 */

/** The least time between two sweeps, whatever the socket does. */
const defaultIntervalMs = 5 * 60_000;

/**
 * How long the socket has to have been down, while the server answers HTTP, before an answer starts a
 * sweep. Longer than the socket's own backoff ceiling (30 s), so a launch or a reconnect — where HTTP
 * answers a moment before the welcome — leaves the sweep to the welcome, as it always did.
 */
const defaultGraceMs = 60_000;

/** The least time between two checks of this account's own rows. Kept across launches. */
const defaultOwnIntervalMs = 7 * 24 * 60 * 60_000;

/** The `meta` key that time is kept under. */
export const ownCheckedKey = "accessSweep.ownCheckedAt";

export interface AccessSweepOptions {
    /**
     * Whether to sweep at all. Absent means always: every mode, "Nothing" included, holds pushed rows
     * the window reads (2026-12-14, M10), so every mode is swept.
     */
    wanted?(): boolean;
    /** Whether the socket is up now. `SyncGateway.online`. Without it, {@link AccessSweep.walked} always sweeps. */
    online?(): boolean;
    /** The walk's share reconcile. `Backfill.reconcileSharesNow`; resolves once it has run or stood down. */
    shares(): Promise<void>;
    /** Held rows this account does not own. `ContainerModel.notOwnedBy`. */
    held(): Promise<string[]>;
    /** Asks about them; answers whether every batch was answered. `PermissionRefresh.verify`. */
    verify(ids: readonly string[]): Promise<boolean>;
    /** Held rows this account owns. `ContainerModel.ownedBy`. Without it, own rows are never asked about. */
    owned?(): Promise<string[]>;
    /** The containers the outbox has anything for, failed items included. Asked once per check. */
    owed?(): ReadonlySet<string>;
    /** When own rows were last answered for, kept across launches (`meta`, {@link ownCheckedKey}). */
    ownCheckedAt?: { read(): number | undefined; write(at: number): void };
    log: Logger;
    intervalMs?: number;
    /** See {@link defaultGraceMs}. */
    graceMs?: number;
    ownIntervalMs?: number;
    now?: () => number;
}

/**
 * The reconnect's check of what this account may still read (ADR 0103), for the changes no frame
 * carries.
 */
export class AccessSweep {
    private running = false;
    /** When a sweep last got an answer. A sweep that could not reach the server does not count. */
    private sweptAt: number | undefined;
    /** When {@link answered} first found the socket down, since it last found it up. */
    private downSince: number | undefined;
    /** When {@link answered} last started a sweep, whether or not it got an answer. */
    private triedAt: number | undefined;
    /** The one sweep put off until the interval has passed. See {@link defer}. */
    private deferred: ReturnType<typeof setTimeout> | undefined;
    /** A connection arrived while a sweep was running, so one more is owed once it ends. */
    private owedAfterRun = false;
    /** Set by {@link stop}: the copy is closing, and nothing is started or put off any more. */
    private stopped = false;

    constructor(private readonly options: AccessSweepOptions) {}

    /** The copy is closing: drops a sweep that was put off, and starts none after this. */
    stop(): void {
        this.stopped = true;
        clearTimeout(this.deferred);
        this.deferred = undefined;
    }

    /**
     * A connection was welcomed. Called once per welcome, which is what "once per connection" rests on;
     * the interval is what keeps a network that flaps from turning that into once every few seconds,
     * and a welcome inside it is swept when it has passed.
     */
    connected(): Promise<void> {
        return this.run();
    }

    /**
     * A walk pass ended (ADR 0041), which proves the server answers HTTP. Sweeps when the socket is
     * **not** up, under the same gates as {@link connected}.
     *
     * Behind a proxy that refuses WebSockets there is never a welcome, so a sweep tied only to one
     * never ran there: a revoke stayed readable in the copy for as long as the proxy stood. The walk is
     * what reaches the server on such a machine, at most every six hours. With the socket up this does
     * nothing: the welcome swept, and a revoke since is pushed.
     */
    walked(): Promise<void> {
        if (this.options.online?.()) {
            return Promise.resolve();
        }
        return this.run();
    }

    /**
     * The server answered this app over HTTP (`Reachability.reached`). Sweeps when the socket has been
     * down for {@link defaultGraceMs} while it does, at most once per interval **whether or not the
     * sweep got its answer** (2026-12-14).
     *
     * Outside "Everything" there is no walk, so behind a proxy that refuses WebSockets — HTTP up, the
     * socket never welcomed — neither {@link connected} nor {@link walked} ever ran, and a container
     * this account lost access to stayed readable in the copy. An answer over HTTP is the proof the
     * server is there; the window's health probe makes one every few seconds, and the plugin copier
     * one every five minutes with no window open. The attempt gate is what keeps a sweep the server
     * keeps refusing (a 429, a 503 from a proxy) from being retried on every one of those answers.
     */
    answered(): Promise<void> {
        const now = (this.options.now ?? Date.now)();
        if (this.options.online?.()) {
            this.downSince = undefined;
            return Promise.resolve();
        }
        this.downSince ??= now;
        if (now - this.downSince < (this.options.graceMs ?? defaultGraceMs) || this.running) {
            return Promise.resolve();
        }
        if (this.triedAt !== undefined && now - this.triedAt < (this.options.intervalMs ?? defaultIntervalMs)) {
            return Promise.resolve();
        }
        this.triedAt = now;
        return this.run();
    }

    /**
     * One sweep, unless the copy keeps nothing — and, when one is running or one was answered within
     * the interval, **put off rather than dropped** (2026-12-14, M10).
     *
     * A connection inside the interval used to be ignored. A share withdrawn during a thirty-second
     * blip two minutes after a sweep was then pushed to nobody and asked about by nobody until some
     * later welcome — which on a stable connection can be days. So the sweep that would have run is
     * owed: one timer for when the interval has passed, however many connections arrive meanwhile,
     * and one more run after a sweep that was already going when the connection arrived.
     */
    private run(): Promise<void> {
        const now = (this.options.now ?? Date.now)();
        const interval = this.options.intervalMs ?? defaultIntervalMs;
        if (this.stopped || !(this.options.wanted?.() ?? true)) {
            return Promise.resolve();
        }
        if (this.running) {
            this.owedAfterRun = true;
            return Promise.resolve();
        }
        if (this.sweptAt !== undefined && now - this.sweptAt < interval) {
            this.defer(this.sweptAt + interval - now);
            return Promise.resolve();
        }
        clearTimeout(this.deferred);
        this.deferred = undefined;
        this.running = true;
        return this.sweep(now).finally(() => {
            this.running = false;
            if (this.owedAfterRun) {
                this.owedAfterRun = false;
                void this.run();
            }
        });
    }

    /** Runs a sweep in `ms`, unless one is already put off; a later connection does not add another. */
    private defer(ms: number): void {
        if (this.deferred !== undefined) {
            return;
        }
        this.deferred = setTimeout(() => {
            this.deferred = undefined;
            void this.run().catch((error: unknown) => {
                this.options.log.warn({ err: error }, "could not run the access sweep that was put off");
            });
        }, ms);
        this.deferred.unref?.();
    }

    private async sweep(startedAt: number): Promise<void> {
        try {
            await this.options.shares();
        } catch (error) {
            // The share list is the cheaper half and the verify below covers everything it would have
            // found, so a failure here is logged and the sweep goes on.
            this.options.log.debug({ err: error }, "could not reconcile shares after reconnecting");
        }
        let ids: string[];
        try {
            ids = await this.options.held();
        } catch (error) {
            this.options.log.warn({ err: error }, "could not list the rows to verify after reconnecting");
            return;
        }
        const answered = await this.options.verify(ids).catch((error: unknown) => {
            this.options.log.debug({ err: error }, "could not verify held rows after reconnecting");
            return false;
        });
        if (answered) {
            this.sweptAt = startedAt;
        }
        this.options.log.info({ rows: ids.length, answered }, "asked again about rows this account does not own");
        await this.sweepOwn(startedAt);
    }

    private async sweepOwn(startedAt: number): Promise<void> {
        const { owned, owed, ownCheckedAt, log } = this.options;
        if (!owned || !ownCheckedAt) {
            return;
        }
        const last = ownCheckedAt.read();
        if (last !== undefined && startedAt - last < (this.options.ownIntervalMs ?? defaultOwnIntervalMs)) {
            return;
        }
        let ids: string[];
        try {
            const waiting = owed?.() ?? new Set<string>();
            ids = (await owned()).filter((id) => !waiting.has(id));
        } catch (error) {
            log.warn({ err: error }, "could not list this account's own rows to verify");
            return;
        }
        const answered = await this.options.verify(ids).catch((error: unknown) => {
            log.debug({ err: error }, "could not verify this account's own rows");
            return false;
        });
        if (answered) {
            ownCheckedAt.write(startedAt);
        }
        log.info({ rows: ids.length, answered }, "asked again about rows this account owns");
    }
}
