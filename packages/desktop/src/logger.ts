/**
 * The main process's log.
 *
 * Deliberately not pino: the server's logger is a dependency of the server, and the desktop app has
 * one job for its log — a file the user can send when something goes wrong, and a console when a
 * developer is watching. Structured, because a message with a container id in it is worth grepping.
 */
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";

export type Level = "debug" | "info" | "warn" | "error";

/**
 * How many lines are kept in memory for {@link Logger.recent}, whatever the file is set to.
 *
 * The point of the ring is that **the interesting thing has usually already happened**. A flag that
 * has to be turned on before reproducing costs a round trip with somebody who has better things to
 * do, and an intermittent fault does not always come back on request. So everything is kept here,
 * including what the file filtered out, and the last few minutes are always there to be handed over.
 */
const ringSize = 1_500;

/**
 * How big the file may get before the previous one is set aside and a new one started.
 *
 * There is exactly one previous file, and that is the point: a log somebody is going to be asked for
 * has to be small enough to send, and old enough to contain the thing that went wrong. Two files of
 * eight megabytes is both. Without this, turning the level up would be a decision about somebody's
 * disk that they never agreed to.
 */
const maxFileBytes = 8 * 1024 * 1024;

export interface Logger {
    debug(fields: Record<string, unknown> | string, message?: string): void;
    info(fields: Record<string, unknown> | string, message?: string): void;
    warn(fields: Record<string, unknown> | string, message?: string): void;
    error(fields: Record<string, unknown> | string, message?: string): void;
    /** The last {@link ringSize} lines, oldest first — every level, whatever the file is set to. */
    recent?(): string[];
    /** Where the file is, so a person can be told where to look. */
    file?(): string | undefined;
    /** What the *file* is currently keeping. The ring always keeps everything. */
    level?(): Level;
    /**
     * Turns the file up or down while the app is running.
     *
     * Because the alternative is asking somebody to set an environment variable, which on Windows
     * means asking them to start the app from a terminal, which is a different application from the
     * one they have the problem with.
     */
    setLevel?(level: Level): void;
}

const order: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export function createLogger(options: { level: Level; file?: string; console?: boolean }): Logger {
    if (options.file) {
        mkdirSync(dirname(options.file), { recursive: true });
    }

    const ring: string[] = [];
    let level = options.level;
    let written = 0;
    if (options.file) {
        try {
            written = statSync(options.file).size;
        } catch {
            // No file yet, which is the ordinary case on a first launch.
        }
    }

    /** Sets the current file aside and starts another, keeping exactly one. */
    const rotate = (file: string): void => {
        try {
            renameSync(file, `${file}.1`);
        } catch {
            // A file that cannot be renamed is not a reason to stop logging, or to stop the app.
        }
        written = 0;
    };

    const write = (level_: Level, fields: Record<string, unknown> | string, message?: string): void => {
        const at = level_;
        const payload =
            typeof fields === "string"
                ? { level: at, time: new Date().toISOString(), msg: fields }
                : { level: at, time: new Date().toISOString(), msg: message ?? "", ...serialise(fields) };
        const line = JSON.stringify(payload);
        // Kept before the level is consulted. The ring is a black box recorder, not a log.
        ring.push(line);
        if (ring.length > ringSize) {
            ring.shift();
        }
        if (order[at] < order[level]) {
            return;
        }
        if (options.file) {
            try {
                if (written > maxFileBytes) {
                    rotate(options.file);
                }
                appendFileSync(options.file, `${line}\n`);
                written += line.length + 1;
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
        error: (fields, message) => write("error", fields, message),
        recent: () => [...ring],
        file: () => options.file,
        level: () => level,
        setLevel: (next: Level) => {
            level = next;
            write("info", { level: next }, "the log level changed");
        }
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
