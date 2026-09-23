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

function reply(call: Call, value: unknown): void {
    try {
        port.postMessage({ id: call.id, ok: true, value } satisfies Reply);
    } catch (error) {
        // A row with something in it a message cannot carry. Refused, rather than never answered.
        port.postMessage({ id: call.id, ok: false, error: toWire(error) } satisfies Reply);
    }
}

port.on("message", (call: Call) => {
    answer(call).then(
        (value) => reply(call, value),
        (error: unknown) => port.postMessage({ id: call.id, ok: false, error: toWire(error) } satisfies Reply)
    );
});
