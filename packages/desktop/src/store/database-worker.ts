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

const engine = new DatabaseEngine(data.directory, new Sealer(data.key), log, data.options);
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
        case "close":
            await engine.close();
            // For a main thread that is blocked rather than awaiting: Windows ending the session
            // (`LocalDatabase.waitClosed`). Said before the reply, which that thread cannot read.
            Atomics.store(closed, 0, 1);
            Atomics.notify(closed, 0);
            return undefined;
    }
}

function reply(call: Call, value: unknown, ranMs: number): void {
    try {
        port.postMessage({ id: call.id, ok: true, value, ranMs } satisfies Reply);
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
 * queued flushes it inside the request (`LocalOrigin.answerFromModel`), so that write is urgent too.
 */
const urgent: Call[] = [];
const rest: Call[] = [];
let running = false;

async function work(): Promise<void> {
    running = true;
    try {
        for (let call = urgent.shift() ?? rest.shift(); call; call = urgent.shift() ?? rest.shift()) {
            const started = performance.now();
            try {
                const value = await answer(call);
                reply(call, value, performance.now() - started);
            } catch (error) {
                port.postMessage({ id: call.id, ok: false, error: toWire(error) } satisfies Reply);
            }
        }
    } finally {
        running = false;
    }
}

port.on("message", (call: Call) => {
    (call.urgent ? urgent : rest).push(call);
    if (!running) {
        void work();
    }
});
