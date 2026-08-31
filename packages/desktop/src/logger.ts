/**
 * The main process's log.
 *
 * Deliberately not pino: the server's logger is a dependency of the server, and the desktop app has
 * one job for its log — a file the user can send when something goes wrong, and a console when a
 * developer is watching. Structured, because a message with a container id in it is worth grepping.
 */
import { appendFileSync, mkdirSync } from "node:fs";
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

export interface Logger {
    debug(fields: Record<string, unknown> | string, message?: string): void;
    info(fields: Record<string, unknown> | string, message?: string): void;
    warn(fields: Record<string, unknown> | string, message?: string): void;
    error(fields: Record<string, unknown> | string, message?: string): void;
    /** The last {@link ringSize} lines, oldest first — every level, whatever the file is set to. */
    recent?(): string[];
    /** Where the file is, so a person can be told where to look. */
    file?(): string | undefined;
}

const order: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export function createLogger(options: { level: Level; file?: string; console?: boolean }): Logger {
    if (options.file) {
        mkdirSync(dirname(options.file), { recursive: true });
    }

    const ring: string[] = [];

    const write = (level: Level, fields: Record<string, unknown> | string, message?: string): void => {
        const payload =
            typeof fields === "string"
                ? { level, time: new Date().toISOString(), msg: fields }
                : { level, time: new Date().toISOString(), msg: message ?? "", ...serialise(fields) };
        const line = JSON.stringify(payload);
        // Kept before the level is consulted. The ring is a black box recorder, not a log.
        ring.push(line);
        if (ring.length > ringSize) {
            ring.shift();
        }
        if (order[level] < order[options.level]) {
            return;
        }
        if (options.file) {
            try {
                appendFileSync(options.file, `${line}\n`);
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
        file: () => options.file
    };
}

/** Errors do not survive `JSON.stringify`; everything else is passed through untouched. */
function serialise(fields: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(fields)) {
        out[key] = value instanceof Error ? { name: value.name, message: value.message, stack: value.stack } : value;
    }
    return out;
}
