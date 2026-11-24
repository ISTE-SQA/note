import { parentPort, workerData } from "node:worker_threads";
import type { KeyObject } from "node:crypto";
import { Sealer } from "./crypto.js";
import { DatabaseEngine } from "./database-engine.js";
import { toWire, type Call, type Reply, type ThreadData } from "./database-wire.js";
import type { Level, Logger } from "../logger.js";

/**
 * The local database's thread (see `database.ts` for why it has one). Everything here is the engine
 * answering messages; nothing decides anything the in-process engine would not.
 */

const data = workerData as ThreadData & { key: KeyObject };
const port = parentPort!;

const say =
    (level: Level) =>
    (fields: Record<string, unknown> | string, message?: string): void => {
        port.postMessage({ log: level, fields: toWire(fields), message } satisfies Reply);
    };
const log: Logger = { debug: say("debug"), info: say("info"), warn: say("warn"), error: say("error") };

const engine = new DatabaseEngine(data.directory, new Sealer(data.key), log, {
    ...data.options,
    queueCheckpoint: () => enqueue({ id: checkpointId, method: "checkpoint" })
});
const closed = new Int32Array(data.closed);

async function answer(call: Call): Promise<unknown> {
    switch (call.method) {
        case "open":
            return engine.open();
        case "query":
            return engine.query(call.text, call.params);
        case "write":
            return engine.write(call.text, call.params);
        case "exec":
            return engine.exec(call.text);
        case "clear":
            return engine.clear();
        case "forgetSetAside":
            return engine.forgetSetAside();
        case "checkpoint":
            return engine.checkpoint();
        case "close":
            await engine.close();
            // For a main thread that is blocked rather than awaiting: Windows ending the session
            // (`LocalDatabase.waitClosed`). Said before the reply, which that thread cannot read.
            Atomics.store(closed, 0, 1);
            Atomics.notify(closed, 0);
            return undefined;
    }
}

function reply(call: Call, value: unknown, ranMs: number, ahead?: Ahead): void {
    if (call.id === checkpointId) {
        return;
    }
    const deliverMs = deliveredIn.get(call);
    deliveredIn.delete(call);
    try {
        port.postMessage({
            id: call.id,
            ok: true,
            value,
            ranMs,
            ...(ahead && { ahead }),
            ...(deliverMs !== undefined && { deliverMs })
        } satisfies Reply);
    } catch (error) {
        // A row with something in it a message cannot carry. Refused, rather than never answered.
        port.postMessage({ id: call.id, ok: false, error: toWire(error) } satisfies Reply);
    }
}

/*
 * **One call at a time, a request's before the rest** (2026-10-23).
 *
 * Every call used to be started as it arrived, and they still went one at a time, but through
 * PGlite's own queue in the order they arrived. So a read the window was waiting on queued behind
 * every statement the walk, the push's catch-up and the projection had already sent. The phone's
 * export showed it: a level of a chat's tree, answered from the copy, took 0.6–2.4 s in the core
 * with its event loop free all along, right after the app came back to the front, which is when
 * the catch-up runs. That is the wait a room shows its spinner through.
 *
 * Postgres here is one connection, so running the calls one at a time costs nothing. Taking them
 * from two queues is the change: an `urgent` call (`database.ts`) goes ahead of every queued call
 * that is not urgent. Each queue keeps its own order. No caller depends on the order between the
 * two: nothing here spans calls in a transaction, and a request that must see a write that is still
 * queued flushes it inside the request (`answerFromModel`, origin/model-reads.ts), so that write is urgent too.
 */
const urgent: Call[] = [];
const rest: Call[] = [];
let running = false;

/*
 * **What ran ahead of a call** (2026-11-21). The fourth export had reads queued 0.9–1.5 s with no
 * request in the trace ahead of them, so the wait was something no request asked for. Running totals
 * of what the engine has run, by kind, read when a call is queued and again when its turn comes, say
 * how much of each ran in between; `restMax` is the longest single background call among them.
 */
type Ahead = { urgent: number; rest: number; restMax: number };
const ran = { urgent: 0, rest: 0 };
/** Background calls in the order they finished, with how long each ran: for `restMax`. */
const restRuns: { at: number; ms: number }[] = [];
let finished = 0;
const queuedAt = new Map<Call, { urgent: number; rest: number; finished: number }>();

function aheadOf(call: Call): Ahead | undefined {
    const queued = queuedAt.get(call);
    queuedAt.delete(call);
    if (!queued) {
        return undefined;
    }
    let restMax = 0;
    for (const run of restRuns) {
        if (run.at > queued.finished && run.ms > restMax) {
            restMax = run.ms;
        }
    }
    return { urgent: ran.urgent - queued.urgent, rest: ran.rest - queued.rest, restMax };
}

async function work(): Promise<void> {
    running = true;
    try {
        for (let call = urgent.shift() ?? rest.shift(); call; call = urgent.shift() ?? rest.shift()) {
            const ahead = aheadOf(call);
            const started = performance.now();
            try {
                const value = await answer(call);
                const ms = performance.now() - started;
                record(call, ms);
                reply(call, value, ms, ahead);
            } catch (error) {
                record(call, performance.now() - started);
                deliveredIn.delete(call);
                if (call.id === checkpointId) {
                    log.warn({ err: error }, "could not checkpoint the local database");
                } else {
                    port.postMessage({ id: call.id, ok: false, error: toWire(error) } satisfies Reply);
                }
            }
        }
    } finally {
        running = false;
    }
}

function record(call: Call, ms: number): void {
    finished += 1;
    if (call.urgent) {
        ran.urgent += ms;
        return;
    }
    ran.rest += ms;
    if (queuedAt.size === 0) {
        // No urgent call is waiting, so none can have this one ahead of it.
        restRuns.length = 0;
        return;
    }
    restRuns.push({ at: finished, ms });
    // What finished before the oldest waiting call was queued is ahead of nobody.
    const oldest = Math.min(...[...queuedAt.values()].map((queued) => queued.finished));
    while ((restRuns[0]?.at ?? Infinity) <= oldest) {
        restRuns.shift();
    }
}

/** The id of the checkpoint this thread queues itself, which nobody is waiting to be answered about. */
const checkpointId = -1;

/** How long each waiting call took to be read off the port. See `Reply.deliverMs`. */
const deliveredIn = new WeakMap<Call, number>();

/** Puts a call in its queue and starts the queue if it is not running. */
function enqueue(call: Call): void {
    if (call.urgent) {
        queuedAt.set(call, { urgent: ran.urgent, rest: ran.rest, finished });
    }
    (call.urgent ? urgent : rest).push(call);
    if (!running) {
        void work();
    }
}

port.on("message", (call: Call) => {
    if (call.sentAt !== undefined) {
        deliveredIn.set(call, Math.max(0, performance.timeOrigin + performance.now() - call.sentAt));
    }
    enqueue(call);
});
