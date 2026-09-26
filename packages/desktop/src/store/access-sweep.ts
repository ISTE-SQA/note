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
 * On a connection being welcomed, in every mode that keeps rows: the share reconcile, and then every
 * held row this account does not own is asked about through the same batched, ACL-filtered read the
 * permission refresh uses. What the answer carries is written back; what it leaves out is forgotten;
 * a request that fails forgets nothing.
 *
 * ### What it costs, and why that is acceptable
 *
 * One request for the share list, plus one batch read per hundred held rows that somebody else owns —
 * for a person with a shared folder of five thousand documents, fifty requests, spent from the same
 * read budget the window uses. An account's own rows are never asked about, and they are nearly
 * always most of a copy. It runs **at most once per connection and at most every
 * {@link defaultIntervalMs}**, so a flapping network that reconnects every few seconds costs one
 * sweep, not one per reconnect. That is the price of a revoke made while this machine was away not
 * staying readable on it indefinitely, and it is paid only when the machine comes back, which is
 * exactly when such a revoke can have happened unseen.
 */

/** The least time between two sweeps, whatever the socket does. */
export const defaultIntervalMs = 5 * 60_000;

export interface AccessSweepOptions {
    /** Whether this copy keeps rows at all. "Nothing" has nothing to sweep. */
    wanted(): boolean;
    /** The walk's share reconcile. `Backfill.reconcileSharesNow`; resolves once it has run or stood down. */
    shares(): Promise<void>;
    /** Held rows this account does not own. `ContainerModel.notOwnedBy`. */
    held(): Promise<string[]>;
    /** Asks about them; answers whether every batch was answered. `PermissionRefresh.verify`. */
    verify(ids: readonly string[]): Promise<boolean>;
    log: Logger;
    intervalMs?: number;
    now?: () => number;
}

export class AccessSweep {
    private running = false;
    /** When a sweep last got an answer. A sweep that could not reach the server does not count. */
    private sweptAt: number | undefined;

    constructor(private readonly options: AccessSweepOptions) {}

    /**
     * A connection was welcomed. Called once per welcome, which is what "once per connection" rests on;
     * the interval is what keeps a network that flaps from turning that into once every few seconds.
     */
    connected(): Promise<void> {
        const now = (this.options.now ?? Date.now)();
        const interval = this.options.intervalMs ?? defaultIntervalMs;
        if (this.running || !this.options.wanted()) {
            return Promise.resolve();
        }
        if (this.sweptAt !== undefined && now - this.sweptAt < interval) {
            return Promise.resolve();
        }
        this.running = true;
        return this.sweep(now).finally(() => {
            this.running = false;
        });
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
    }
}
