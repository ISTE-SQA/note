import { Worker } from "node:worker_threads";
import { DatabaseEngine } from "./database-engine.js";
import { fromWire, type Call, type Reply, type ThreadData } from "./database-wire.js";
import { costed, requestCost, type RequestCost } from "../request-cost.js";
import type { Sealer } from "./crypto.js";
import type { Logger } from "../logger.js";

/**
 * The local copy's database, **on a thread of its own** (see `database-engine.ts` for the database).
 *
 * ### Why a thread
 *
 * PGlite is Postgres compiled to WebAssembly, and it runs wherever it is constructed. In the main
 * process that is the thread that also serves the window its shell over the loopback origin, answers
 * its IPC, runs the sync socket and fires every timer — and in Electron it is the browser's own UI
 * thread as well. An open is Postgres starting up: compiling a 10 MB module, reading its catalogues,
 * and after anything but a clean close **replaying its log**, which measured 5 s of solid CPU on this
 * machine for a copy killed mid-burst (26,000 containers, 971 MB read and much of it rewritten). The
 * open was never awaited, and that made no difference: work that holds the thread is not made
 * cheaper by nobody waiting for its promise. On a laptop just booted, that was a window that took
 * 13 s to paint, a shell check that timed out against a server that had answered, and a socket whose
 * handshake took as long as the database did — all of it one log, from one machine.
 *
 * On a `worker_threads` thread the same work competes with nothing the person is looking at. The
 * interface is the one it always had: every method is a message, and every answer comes back as one.
 *
 * ### Inline, for the tests
 *
 * `thread: false` — the default — runs the engine in this thread, exactly as before. The unit suites
 * run against it because they test what the database *answers*; one suite (`database-thread.test.ts`)
 * runs the thread itself. The app always asks for the thread (`core.ts`).
 */
export class LocalDatabase {
    private readonly inline: DatabaseEngine | undefined;
    private thread: DatabaseThread | undefined;
    /** The thread {@link close} last told to close, for {@link waitClosed}. */
    private closing: DatabaseThread | undefined;

    constructor(
        private readonly directory: string,
        private readonly sealer: Sealer,
        private readonly log: Logger,
        private readonly options: { checkpointAfterMs?: number; thread?: boolean } = {}
    ) {
        this.inline = options.thread
            ? undefined
            : new DatabaseEngine(directory, sealer, log, { checkpointAfterMs: options.checkpointAfterMs });
    }

    /**
     * Brings the database up: what is on disk if it opens, an empty database if not. Resolves to
     * whether it was **loaded** — see `DatabaseEngine.open`. Every query waits on it by itself.
     */
    open(): Promise<{ loaded: boolean }> {
        if (this.inline) {
            return this.inline.open();
        }
        this.thread ??= new DatabaseThread(this.directory, this.sealer, this.log, {
            checkpointAfterMs: this.options.checkpointAfterMs
        });
        return this.thread.call({ method: "open" }) as Promise<{ loaded: boolean }>;
    }

    /*
     * The three statements are **costed** to the request to the local origin that is waiting on them,
     * if one is (`request-cost.ts`), and on the thread they go ahead of everything no request is
     * waiting on (`database-worker.ts`).
     */
    async query<T>(text: string, params: unknown[] = []): Promise<T[]> {
        return costed(async () => {
            if (this.inline) {
                return this.inline.query<T>(text, params);
            }
            return (await this.opened().call({ method: "query", text, params, urgent: urgent() })) as T[];
        });
    }

    async write(text: string, params: unknown[] = []): Promise<void> {
        return costed(async () => {
            if (this.inline) {
                return this.inline.write(text, params);
            }
            await this.opened().call({ method: "write", text, params, urgent: urgent() });
        });
    }

    async exec(text: string): Promise<void> {
        return costed(async () => {
            if (this.inline) {
                return this.inline.exec(text);
            }
            await this.opened().call({ method: "exec", text, urgent: urgent() });
        });
    }

    async clear(): Promise<void> {
        if (this.inline) {
            return this.inline.clear();
        }
        await this.opened().call({ method: "clear" });
    }

    forgetSetAside(): void {
        if (this.inline) {
            this.inline.forgetSetAside();
            return;
        }
        void this.thread?.call({ method: "forgetSetAside" }).catch((error: unknown) => {
            this.log.warn({ err: error }, "could not remove the database that was set aside");
        });
    }

    async close(): Promise<void> {
        if (this.inline) {
            return this.inline.close();
        }
        const thread = this.thread;
        this.thread = undefined;
        this.closing = thread;
        await thread?.close();
    }

    /**
     * Blocks this thread until the database has closed, for at most `ms`, and says whether it did.
     *
     * For the one moment nothing may be awaited: Windows ending the session. Once `session-end` has
     * been handled, Windows ends the process, and Electron emits neither `before-quit` nor `will-quit`
     * on the way — so the close that `will-quit` holds the quit for never happens, and the next launch
     * replays the log. With the engine on its own thread this thread can simply wait: the thread it is
     * waiting on is not the one it is blocking. Call {@link close} first; this only waits for it.
     *
     * Always false inline, where nothing could close while this thread waits.
     */
    waitClosed(ms: number): boolean {
        return this.closing?.wait(ms) ?? false;
    }

    private opened(): DatabaseThread {
        if (!this.thread) {
            // What the engine says to the same mistake, so the two modes cannot disagree about it.
            throw new Error("The local database was never opened");
        }
        return this.thread;
    }
}

/** Whether a request to the local origin is waiting on this statement — see `RequestCost.done`. */
function urgent(): boolean {
    const cost = requestCost.getStore();
    return cost !== undefined && !cost.done && !cost.background;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** The worker, and the requests in flight to it. */
class DatabaseThread {
    private readonly worker: Worker;
    private readonly pending = new Map<
        number,
        { resolve(value: unknown): void; reject(error: Error): void; cost: RequestCost | undefined }
    >();
    private next = 1;
    private readonly closed = new SharedArrayBuffer(4);
    /** Why the thread is gone, once it is — every call after that is refused with it. */
    private gone: Error | undefined;

    constructor(
        directory: string,
        sealer: Sealer,
        private readonly log: Logger,
        options: { checkpointAfterMs?: number }
    ) {
        const source = import.meta.url.endsWith(".ts");
        // Beside this file, compiled or not: `.js` in the app, and `.ts` under vitest, where tsx is
        // what makes a TypeScript entry point runnable in a thread at all.
        const entry = new URL(source ? "./database-worker.ts" : "./database-worker.js", import.meta.url);
        const data: ThreadData & { key: unknown } = {
            directory,
            options,
            closed: this.closed,
            key: sealer.shareable()
        };
        this.worker = new Worker(entry, {
            workerData: data,
            ...(source && { execArgv: ["--import", "tsx"] }),
            name: "local database"
        });
        // Not what keeps the app alive: the calls in flight are, and only while there are some.
        this.worker.unref();
        this.worker.on("message", (reply: Reply) => this.receive(reply));
        this.worker.on("error", (error: Error) => {
            this.log.error({ err: error }, "the local database's thread failed");
            this.fail(error);
        });
        this.worker.on("exit", (code) => {
            this.fail(new Error(`The local database's thread exited (${code})`));
        });
    }

    call(body: DistributiveOmit<Call, "id">): Promise<unknown> {
        if (this.gone) {
            return Promise.reject(this.gone);
        }
        const id = this.next++;
        return new Promise((resolve, reject) => {
            if (this.pending.size === 0) {
                this.worker.ref();
            }
            // Taken now: the answer comes back on the thread's message, outside the request's context.
            this.pending.set(id, { resolve, reject, cost: requestCost.getStore() });
            this.worker.postMessage({ ...body, id, sentAt: performance.timeOrigin + performance.now() } as Call);
        });
    }

    async close(): Promise<void> {
        try {
            await this.call({ method: "close" });
        } finally {
            this.gone = new Error("The local database is closed");
            await this.worker.terminate();
        }
    }

    /** See `LocalDatabase.waitClosed`. */
    wait(ms: number): boolean {
        const flag = new Int32Array(this.closed);
        Atomics.wait(flag, 0, 0, ms);
        // The flag and not the wake-up: only the engine closing sets it.
        return Atomics.load(flag, 0) === 1;
    }

    private receive(reply: Reply): void {
        if ("log" in reply) {
            const fields = fromWire(reply.fields) as Record<string, unknown> | string;
            this.log[reply.log](fields, reply.message);
            return;
        }
        const waiting = this.pending.get(reply.id);
        if (!waiting) {
            return;
        }
        this.pending.delete(reply.id);
        if (this.pending.size === 0) {
            this.worker.unref();
        }
        if (reply.ok) {
            if (waiting.cost && reply.ranMs !== undefined) {
                waiting.cost.dbRun += reply.ranMs;
            }
            if (waiting.cost && reply.ahead) {
                waiting.cost.dbAhead += reply.ahead.urgent;
                waiting.cost.dbBackground += reply.ahead.rest;
                waiting.cost.dbBackgroundMax = Math.max(waiting.cost.dbBackgroundMax, reply.ahead.restMax);
            }
            if (waiting.cost && reply.deliverMs !== undefined) {
                waiting.cost.dbDeliver += reply.deliverMs;
            }
            waiting.resolve(reply.value);
        } else {
            waiting.reject(fromWire(reply.error) as Error);
        }
    }

    private fail(error: Error): void {
        this.gone ??= error;
        for (const waiting of this.pending.values()) {
            waiting.reject(this.gone);
        }
        this.pending.clear();
    }
}
