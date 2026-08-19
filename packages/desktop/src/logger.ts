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

export interface Logger {
    debug(fields: Record<string, unknown> | string, message?: string): void;
    info(fields: Record<string, unknown> | string, message?: string): void;
    warn(fields: Record<string, unknown> | string, message?: string): void;
    error(fields: Record<string, unknown> | string, message?: string): void;
}

const order: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export function createLogger(options: { level: Level; file?: string; console?: boolean }): Logger {
    if (options.file) {
        mkdirSync(dirname(options.file), { recursive: true });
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
        error: (fields, message) => write("error", fields, message)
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
