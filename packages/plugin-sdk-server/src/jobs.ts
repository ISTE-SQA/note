import { sleep } from "./backoff.js";

/**
 * Long, paced, cancellable work against somebody else's server (ADR 0023).
 *
 * Every mirror in this product grew the same pair of actions the moment somebody asked for one:
 * *read this room to its beginning*, *fetch every page of this wiki*. They are the opposite of what
 * a mirror does the rest of the time — bounded, lazy, one page when a reader asks — and the three
 * things they all need are the three things here:
 *
 * - **A pace.** The bulk actions exist to fetch thousands of items, and the whole reason the mirrors
 *   are lazy is that a company's chat server is not a thing to hammer. So a job waits between
 *   requests, and the wait is the price of asking for everything at once. Not a token bucket: the
 *   upstream call is a batch that already takes real time, so a floor on the gap between batches is
 *   both the simple implementation and the honest one.
 * - **One at a time, per subject.** A second "fetch everything" for a room already being fetched is
 *   not twice the speed, it is two passes storing the same page — the bug the chat mirror's queue was
 *   written for, at a hundred times the volume.
 * - **A way to stop.** A job started by a menu item may run for minutes. Something has to be able to
 *   end it, and it must end at the *next* pause rather than mid-write, which is what makes stopping
 *   safe: nothing here is a transaction, so the only harmless place to give up is between items.
 *
 * There is deliberately no persistence. A service restart cancels every job, and the actions are all
 * resumable by construction — they ask for what is missing, so running one again after a restart
 * carries on rather than starting over.
 */

export interface JobControl {
    /** True once somebody has cancelled this job. Checked between items, never mid-write. */
    readonly cancelled: boolean;
    /**
     * Waits out the pace, and resolves early on cancellation. Call it *before* each upstream
     * request — the first call is free, so a one-item job is not slowed down by a rate limit it
     * never reaches.
     */
    pace(): Promise<void>;
    /** How many items the job has reported so far, for the message it ends with. */
    readonly done: number;
    /** Records progress. What an item is, is the job's business — pages, messages, files. */
    progress(count: number): void;
}

export interface BulkJobOptions {
    /** Minimum gap between upstream requests, in milliseconds. */
    paceMs: number;
}

class Job implements JobControl {
    cancelled = false;
    done = 0;
    private last = 0;

    constructor(private readonly paceMs: number) {}

    async pace(): Promise<void> {
        const wait = this.last === 0 ? 0 : this.paceMs - (Date.now() - this.last);
        if (wait > 0) {
            await sleep(wait);
        }
        this.last = Date.now();
    }

    progress(count: number): void {
        this.done += count;
    }
}

/** Raised by {@link BulkJobs.start} when the subject already has a job running. */
export class JobAlreadyRunning extends Error {
    constructor(readonly key: string) {
        super("That is already being fetched");
        this.name = "JobAlreadyRunning";
    }
}

/**
 * The jobs a service has in flight, keyed by whatever the service considers a subject — a room
 * container, a wiki site.
 */
export class BulkJobs {
    private readonly running = new Map<string, Job>();

    constructor(private readonly options: BulkJobOptions) {}

    isRunning(key: string): boolean {
        return this.running.has(key);
    }

    /**
     * Runs `work` as the job for `key`, refusing if one is already there.
     *
     * Refusing rather than queueing: the caller is a person who pressed a menu item, and the useful
     * answer to "fetch this again" while it is being fetched is to say so, not to promise a second
     * pass in ten minutes' time.
     */
    async start<T>(key: string, work: (job: JobControl) => Promise<T>): Promise<T> {
        if (this.running.has(key)) {
            throw new JobAlreadyRunning(key);
        }
        const job = new Job(this.options.paceMs);
        this.running.set(key, job);
        try {
            return await work(job);
        } finally {
            this.running.delete(key);
        }
    }

    /** Asks the job for `key` to stop at its next pause. Returns whether there was one. */
    cancel(key: string): boolean {
        const job = this.running.get(key);
        if (!job) {
            return false;
        }
        job.cancelled = true;
        return true;
    }

    /** Stops everything — what a service does on the way down. */
    cancelAll(): void {
        for (const job of this.running.values()) {
            job.cancelled = true;
        }
    }
}
