import { AsyncLocalStorage } from "node:async_hooks";

/**
 * **What one request to the local origin spent in the database** (2026-10-23).
 *
 * The second export from the Android app with `local` and `stalled` on it showed reads the copy
 * answers — a level of a chat's tree, mostly — taking 0.6–2.4 s inside this process with `stalled` at
 * zero: the loop was never held for long, and the answer still did not come. The statements behind
 * such a read are a handful, so the wait is either PGlite's queue (every statement of every caller
 * goes through one connection, one at a time, with a turn of the loop before each) or something that
 * is not the database at all. Summing the time each of the request's own statements took, from being
 * asked for to being answered, tells those apart: `db` near `local` is the queue, `db` near zero is
 * not.
 *
 * Carried by `AsyncLocalStorage`, so the database learns which request asked without every call in
 * between passing it along. Statements run outside any request — the walk, the push, the projection's
 * timer — are counted nowhere. The same store tells the database's thread which statements a request is
 * waiting on, so those go first (`database-worker.ts`).
 */
export interface RequestCost {
    /** Milliseconds, summed over this request's statements — overlapping ones each count in full. */
    db: number;
    /** The part of {@link db} the database spent running them, where it said; the rest is the queue. */
    dbRun: number;
    statements: number;
    /**
     * What the database ran while this request's statements waited their turn (2026-11-21): other
     * requests' statements, background ones (the walk, the push, the projection), and the longest
     * single background one. `db` − `db-run` says how long the queue was; these say whose it was.
     */
    dbAhead: number;
    dbBackground: number;
    dbBackgroundMax: number;
    /**
     * How long its statements took to be read by the database's thread at all (2026-11-24): the thread
     * busy outside its queue, where {@link dbAhead} and {@link dbBackground} cannot see.
     */
    dbDeliver: number;
    /**
     * Asked with `x-note-priority: background` (2026-11-21): the window's own housekeeping — the
     * re-check after a reconnect — whose statements must not go ahead of a read somebody is waiting
     * to see. They are costed as usual and queued with the walk's.
     */
    background: boolean;
    /**
     * Set once the answer's head has gone out. Work the request started and left running — a timer,
     * a catch-up it nudged — carries this same store, and must not go ahead of anything as if a
     * request were still waiting on it.
     */
    done: boolean;
}

/** An empty tally for one request. */
export function newRequestCost(): RequestCost {
    return {
        db: 0,
        dbRun: 0,
        statements: 0,
        dbAhead: 0,
        dbBackground: 0,
        dbBackgroundMax: 0,
        dbDeliver: 0,
        background: false,
        done: false
    };
}

/** The tally of the request being answered, carried through its awaits. */
export const requestCost = new AsyncLocalStorage<RequestCost>();

/** Runs one statement, and adds what it took to the request asking for it, if any is. */
export async function costed<T>(statement: () => Promise<T>): Promise<T> {
    const cost = requestCost.getStore();
    if (!cost) {
        return statement();
    }
    const started = performance.now();
    try {
        return await statement();
    } finally {
        cost.db += performance.now() - started;
        cost.statements += 1;
    }
}
