/**
 * The main process's log.
 *
 * Deliberately not pino: the server's logger is a dependency of the server, and the desktop app has
 * one job for its log — a file the user can send when something goes wrong, and a console when a
 * developer is watching. Structured, because a message with a container id in it is worth grepping.
 */
import { appendFileSync, chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type Level = "debug" | "info" | "warn" | "error";

export interface Logger {
    debug(fields: Record<string, unknown> | string, message?: string): void;
    info(fields: Record<string, unknown> | string, message?: string): void;
    warn(fields: Record<string, unknown> | string, message?: string): void;
    error(fields: Record<string, unknown> | string, message?: string): void;
}

const order: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/**
 * The process's logger: JSON lines at `level` and above, to a file readable by this account only
 * when one is named, and to the console unless `console` is false.
 */
export function createLogger(options: { level: Level; file?: string; console?: boolean }): Logger {
    /*
     * Readable by this account only, as `session.json` is. The log carries the account's email, paths
     * under the person's profile and the server's address, and on a shared machine the default mode
     * hands all of it to every other account. A log written by an older build is tightened here, once,
     * because the mode given to `appendFileSync` applies only to a file it creates.
     */
    if (options.file) {
        mkdirSync(dirname(options.file), { recursive: true, mode: 0o700 });
        try {
            chmodSync(dirname(options.file), 0o700);
            chmodSync(options.file, 0o600);
        } catch {
            // No log yet, which the first line will make; or a filesystem with no modes to set.
        }
    }

    const write = (level: Level, fields: Record<string, unknown> | string, message?: string): void => {
        if (order[level] < order[options.level]) {
            return;
        }
        const payload =
            typeof fields === "string"
                ? { level, time: new Date().toISOString(), msg: fields }
                : { level, time: new Date().toISOString(), msg: message ?? "", ...serialise(fields) };
        const line = JSON.stringify(payload);
        if (options.file) {
            try {
                appendFileSync(options.file, `${line}\n`, { mode: 0o600 });
            } catch {
                // A log that cannot be written is not a reason to stop the application.
            }
        }
        if (options.console !== false) {
            process.stdout.write(`${line}\n`);
        }
    };

    return {
        debug: (fields, message) => write("debug", fields, message),
        info: (fields, message) => write("info", fields, message),
        warn: (fields, message) => write("warn", fields, message),
        error: (fields, message) => write("error", fields, message)
    };
}

/** Errors do not survive `JSON.stringify`; everything else is passed through untouched. */
function serialise(fields: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(fields)) {
        out[key] = value instanceof Error ? shapeOf(value) : value;
    }
    return out;
}

/**
 * An error, **including what caused it**, which is where the whole answer usually is.
 *
 * `fetch` in Node reports every network failure as the same three words — `TypeError: fetch failed` —
 * and puts the thing that actually happened in `cause`: `ECONNREFUSED` (nothing is listening there),
 * `ETIMEDOUT` (something is, and it never answered), `ENOTFOUND`, `ECONNRESET`, or an `AbortError`
 * from a deadline of ours. Those are four completely different faults with four different fixes, and
 * dropping the field turned all of them into one useless sentence in the log — which cost a round of
 * this exact investigation, reading "fetch failed" and being unable to say whether the server was
 * absent or merely slower than we were willing to wait.
 */
function shapeOf(error: Error, depth = 0): Record<string, unknown> {
    const cause = (error as { cause?: unknown }).cause;
    // `AggregateError`, which is what a fetch to a host with several addresses fails as.
    const inside = (error as { errors?: unknown }).errors;
    return {
        name: error.name,
        message: error.message,
        // The syscall fields `undici` and `node:net` add, which name the fault precisely.
        ...pick(error, ["code", "errno", "syscall", "address", "port"]),
        stack: error.stack,
        // Two deep is enough for `fetch failed` → `AggregateError` → the socket error inside it.
        ...(cause instanceof Error && depth < 2 ? { cause: shapeOf(cause, depth + 1) } : {}),
        ...(Array.isArray(inside) && depth < 2
            ? {
                  errors: inside
                      .slice(0, 4)
                      .map((one) => (one instanceof Error ? shapeOf(one, depth + 1) : String(one)))
              }
            : {})
    };
}

function pick(from: object, keys: string[]): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const key of keys) {
        const value = (from as Record<string, unknown>)[key];
        if (value !== undefined) {
            out[key] = value;
        }
    }
    return out;
}
