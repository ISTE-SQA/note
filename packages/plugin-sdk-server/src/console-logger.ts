import type { Logger } from "./logger.js";

/**
 * The logger our own plugin services write their log with: one line per call on the process's
 * console, `[<name>] <message>` followed by the first argument after the message (or `""`).
 *
 * The SDK still never logs uninvited (see {@link Logger}); this is for a service that owns its
 * process and calls it explicitly, where stdout is the log and not a protocol. `level` is read the
 * way every one of those services read `LOG_LEVEL`: `"silent"` says nothing at all, `"debug"` adds
 * the debug lines, and any other value — `"info"` when unset — says info, warnings and errors.
 * Arguments after the first are dropped, as they always were.
 */
export function consoleLogger(name: string, level: string = process.env.LOG_LEVEL ?? "info"): Logger {
    const quiet = level === "silent";
    /* eslint-disable no-console */
    return {
        debug: (message, meta) => !quiet && level === "debug" && console.log(`[${name}] ${message}`, meta ?? ""),
        info: (message, meta) => !quiet && console.log(`[${name}] ${message}`, meta ?? ""),
        warn: (message, meta) => !quiet && console.warn(`[${name}] ${message}`, meta ?? ""),
        error: (message, meta) => !quiet && console.error(`[${name}] ${message}`, meta ?? "")
    };
    /* eslint-enable no-console */
}
