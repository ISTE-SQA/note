import { Queue, Worker, type ConnectionOptions, type JobsOptions } from "bullmq";
import { Redis } from "ioredis";
import type { Config } from "../config.js";
import type { Logger } from "../logger.js";

/**
 * Background work (Note.md §3.6, D13). Four kinds, all of them things a user must not wait for:
 * indexing a container that has stopped changing, pulling text out of a PDF, collecting orphaned
 * objects, and rendering an export in a headless browser.
 *
 * Queues live in Redis so that a job survives a restart and so that the render service — a separate
 * process with a Chromium in it — consumes its queue without the API knowing where it runs. When
 * Redis is unreachable the queue degrades to running jobs in-process, exactly as the fan-out bus
 * degrades to a local bus: a single instance still works correctly, it simply cannot be scaled.
 */

export interface JobPayloads {
    /** Reindex one container. Keyed by container id, which is what debounces a burst of edits. */
    index: { containerId: string };
    /** Extract text from a blob's bytes once they are verified. */
    extract: { blobId: string };
    /** Sweep unreferenced blobs. Enqueued on a repeating schedule, and by hand from tests. */
    gc: Record<string, never>;
    /**
     * Store a batch of blobs more cheaply than they arrived (ADR 0005). Keyed, like `gc` and for the
     * same reason: several instances ticking should produce one sweep rather than one each, and a
     * sweep already queued does not need a second.
     */
    compact: Record<string, never>;
    /** Render an export. Consumed by the render service, never by the API process. */
    export: { exportJobId: string };
    /**
     * Have the owning plugin's service write an export (ADR 0006). Consumed by the API, which hands the
     * job on to `export` — the render service — when the service does not answer.
     */
    "export.service": { exportJobId: string };
    /**
     * Walk a workflow run until it finishes or parks (ADR 0037).
     *
     * Not keyed: a run is enqueued once when it starts and again on every answer that unparks it, and
     * dropping the second because the first is still in the completed set would strand the run.
     */
    workflow: { runId: string };
    /** The periodic sweep: due schedules, expired parks, old delivery keys. */
    "workflow.tick": Record<string, never>;
    /**
     * Carry one chat turn as far as it goes (ADR 0009).
     *
     * Not keyed, for the same reason a workflow run is not: a turn is enqueued when it starts and
     * again on every answer that unparks it, and dropping the second because the first is still in
     * the completed set would strand the conversation.
     */
    "agent.turn": { turnId: string };
    /** The periodic sweep: questions nobody answered, turns nothing is carrying any more. */
    "agent.tick": Record<string, never>;
    /**
     * A notification's push to this person's phones, sent once it has gone unread for a moment
     * (`PushService`, `PUSH_GRACE_MS`). Keyed by the notification, so a re-raise inside the wait is
     * one push and not two.
     */
    "push.notify": { userId: string; notificationId: string };
    /**
     * The retention sweep: trash entries whose week is up, deleted for good (ADR 0123).
     *
     * Keyed, like `gc` and for the same reason — several server instances ticking should produce one
     * sweep rather than one each, and a sweep that is already queued does not need a second.
     */
    trash: Record<string, never>;
    /**
     * Storage accounting (ADR 0163): fold the triggers' deltas into the per-account counts, and recount
     * a few accounts from scratch. Keyed, so several instances ticking produce one fold.
     */
    storage: Record<string, never>;
}

export type JobName = keyof JobPayloads;

/**
 * Enqueues the heartbeat job `name`, keyed `"tick"`, every `interval` ms from a local `unref`ed timer,
 * logging `failure` when a tick cannot be queued. Returns the stopper. See `Workflows.start` for why
 * a heartbeat is a local timer enqueuing a keyed job.
 */
export function startTick(
    jobs: Jobs,
    log: Logger,
    name: "workflow.tick" | "agent.tick",
    failure: string,
    interval: number
): () => void {
    const timer = setInterval(() => {
        void jobs.enqueue(name, {}, { key: "tick" }).catch((error: unknown) => log.error({ err: error }, failure));
    }, interval);
    timer.unref();
    return () => clearInterval(timer);
}

/**
 * Prefix for every queue in Redis, so one Redis really can host a dev and a test instance side by
 * side.
 *
 * It said that before it was true. The prefix was the constant `"note"`, so a test run and a `npm run
 * dev` server pointed at the same Redis shared **every queue** — and the symptom was as bad as it
 * sounds: a test enqueued a job, the *dev server* consumed it, and the test then asserted against
 * in-process state that had been built in another process running whatever code was checked out at
 * the time. It reads as an impossible failure (the database says the work happened; the object that
 * did it has no memory of it), which is a long way to travel to find a queue name.
 *
 * Keyed on `NODE_ENV`, because that is exactly the distinction being drawn. Anything more — a random
 * per-process suffix — would break the one thing the prefix is for, which is several instances of the
 * *same* deployment sharing work.
 *
 * `QUEUE_PREFIX` overrides it, for the case `NODE_ENV` cannot express: **two dev stacks on one
 * machine**, one pointed at the real model gateway and one at the mock. They are both `development`,
 * so they shared every queue — and a chat turn enqueued by the mock stack was run by the other one,
 * against a real model, which looks like the agent ignoring its configuration rather than like a
 * queue name.
 */
export const queuePrefixFor = (config: Pick<Config, "NODE_ENV" | "QUEUE_PREFIX">): string =>
    config.QUEUE_PREFIX ?? (config.NODE_ENV === "test" ? "note-test" : "note");

export interface EnqueueOptions {
    /**
     * A stable id for this unit of work. A second enqueue under the same key while the first is still
     * waiting is dropped — which is the whole of the debounce: `index` keys on the container id, so a
     * document edited fifty times in a minute is indexed once.
     */
    key?: string;
    /** Milliseconds to wait before the job becomes runnable. */
    delay?: number;
}

export type JobHandler<K extends JobName> = (data: JobPayloads[K]) => Promise<void>;

export interface Jobs {
    /**
     * Whether a job outlives the process that enqueued it.
     *
     * False for {@link InlineJobs}, and the difference matters to exactly one caller: work that has
     * to be picked up again after a restart asks the queue to redeliver it, and when there is no
     * queue to remember, somebody has to go and look for what was dropped (ADR 0009).
     */
    readonly durable: boolean;
    enqueue<K extends JobName>(name: K, data: JobPayloads[K], options?: EnqueueOptions): Promise<void>;
    /** Registers the handler *and* starts consuming, when this process runs workers at all. */
    register<K extends JobName>(name: K, handler: JobHandler<K>): void;
    /** Resolves when nothing is queued, delayed or running. For tests and for graceful shutdown. */
    idle(): Promise<void>;
    close(): Promise<void>;
}

/**
 * The Redis-backed implementation. Queues are created lazily: a process that only enqueues `index`
 * has no reason to open a connection for the export queue.
 */
export class BullJobs implements Jobs {
    readonly durable = true;
    private readonly queues = new Map<JobName, Queue>();
    private readonly workers: Worker[] = [];

    private constructor(
        private readonly connection: ConnectionOptions,
        private readonly config: Config,
        private readonly log: Logger
    ) {}

    static async connect(config: Config, log: Logger): Promise<Jobs> {
        // Reachability is probed with our own client and the queues then get connection *options*
        // rather than that client: the probe has to give up after one try, and a worker blocking on
        // Redis must never give up at all (`maxRetriesPerRequest: null` below).
        const probe = new Redis(config.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
        // ioredis emits `error` as well as rejecting `connect()`, and an unhandled `error` on an
        // EventEmitter is a process-level crash in Node. Falling back to in-process jobs is a
        // supported outcome here, not an incident, so the event is swallowed and the rejection is
        // what gets logged.
        probe.on("error", () => undefined);
        try {
            await probe.connect();
            log.info("connected to the job queue");
            return new BullJobs(
                {
                    url: config.REDIS_URL,
                    // BullMQ blocks on Redis for its `brpoplpush`; a retry limit would abort those reads.
                    maxRetriesPerRequest: null
                },
                config,
                log
            );
        } catch (error) {
            log.warn({ err: error }, "Redis unavailable; running background jobs in-process");
            return new InlineJobs(log);
        } finally {
            await probe.quit().catch(() => probe.disconnect());
        }
    }

    private queue(name: JobName): Queue {
        let queue = this.queues.get(name);
        if (!queue) {
            queue = new Queue(name, { connection: this.connection, prefix: queuePrefixFor(this.config) });
            this.queues.set(name, queue);
        }
        return queue;
    }

    async enqueue<K extends JobName>(name: K, data: JobPayloads[K], options: EnqueueOptions = {}): Promise<void> {
        const jobOptions: JobsOptions = {
            // A keyed job is removed the moment it finishes, one way or the other. BullMQ refuses to
            // add a job whose id still exists *anywhere*, including in the completed set — so keeping
            // history for a keyed job would mean a container indexed once could never be reindexed.
            // The unkeyed queues keep a short history instead, where it is worth having.
            removeOnComplete: options.key ? true : 100,
            removeOnFail: options.key ? true : 500,
            attempts: 3,
            backoff: { type: "exponential", delay: 2000 },
            ...(options.key && { jobId: options.key }),
            ...(options.delay !== undefined && { delay: options.delay })
        };
        try {
            await this.queue(name).add(name, data, jobOptions);
        } catch (error) {
            // A queue that cannot be written to must not fail the request that triggered it: every
            // job here is derived state that a later run recomputes.
            this.log.error({ err: error, job: name }, "failed to enqueue a job");
        }
    }

    register<K extends JobName>(name: K, handler: JobHandler<K>): void {
        if (!this.config.WORKERS_ENABLED) {
            return;
        }
        const worker = new Worker(
            name,
            async (job) => {
                await handler(job.data as JobPayloads[K]);
            },
            {
                connection: this.connection,
                prefix: queuePrefixFor(this.config),
                concurrency: this.config.WORKER_CONCURRENCY
            }
        );
        worker.on("failed", (job, error) => {
            this.log.error({ err: error, job: name, jobId: job?.id }, "job failed");
        });
        this.workers.push(worker);
    }

    async idle(): Promise<void> {
        const deadline = Date.now() + 30_000;
        for (;;) {
            const counts = await Promise.all(
                [...this.queues.values()].map((queue) => queue.getJobCounts("waiting", "active", "delayed"))
            );
            const outstanding = counts.reduce(
                (sum, count) => sum + (count.waiting ?? 0) + (count.active ?? 0) + (count.delayed ?? 0),
                0
            );
            if (outstanding === 0 || Date.now() > deadline) {
                return;
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
    }

    async close(): Promise<void> {
        await Promise.allSettled(this.workers.map((worker) => worker.close()));
        await Promise.allSettled([...this.queues.values()].map((queue) => queue.close()));
    }
}

/**
 * The fallback, and what tests run against: jobs execute in this process, immediately, and `idle()`
 * waits for the ones in flight. Deduplication by key still holds, so debounce semantics are the same.
 */
export class InlineJobs implements Jobs {
    readonly durable = false;
    private readonly handlers = new Map<JobName, JobHandler<JobName>>();
    private readonly running = new Set<Promise<void>>();
    private readonly pending = new Set<string>();

    constructor(private readonly log: Logger) {}

    async enqueue<K extends JobName>(name: K, data: JobPayloads[K], options: EnqueueOptions = {}): Promise<void> {
        const handler = this.handlers.get(name);
        if (!handler) {
            return;
        }
        const key = options.key ? `${name}:${options.key}` : undefined;
        if (key) {
            if (this.pending.has(key)) {
                return;
            }
            this.pending.add(key);
        }
        const run = (async () => {
            if (options.delay) {
                await new Promise((resolve) => setTimeout(resolve, options.delay));
            }
            if (key) {
                this.pending.delete(key);
            }
            try {
                await handler(data);
            } catch (error) {
                this.log.error({ err: error, job: name }, "job failed");
            }
        })();
        this.running.add(run);
        void run.finally(() => this.running.delete(run));
    }

    register<K extends JobName>(name: K, handler: JobHandler<K>): void {
        this.handlers.set(name, handler as JobHandler<JobName>);
    }

    async idle(): Promise<void> {
        while (this.running.size > 0) {
            await Promise.allSettled([...this.running]);
        }
    }

    async close(): Promise<void> {
        await this.idle();
        this.handlers.clear();
    }
}
