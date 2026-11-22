import type { Logger } from "../logger.js";

/**
 * A console, in the shape the services want.
 *
 * The services take a pino logger and this is a CLI, so what is wanted is the same methods writing to
 * the terminal. `child()` answers itself, because a logger that hands out children is how a service
 * names its own lines and none of that matters here.
 */
export const consoleLogger = {
    level: "info",
    silent: () => undefined,
    trace: () => undefined,
    debug: () => undefined,
    info: (...args: unknown[]) => console.log(...args.map(readable)),
    warn: (...args: unknown[]) => console.warn(...args.map(readable)),
    error: (...args: unknown[]) => console.error(...args.map(readable)),
    fatal: (...args: unknown[]) => console.error(...args.map(readable)),
    child: () => consoleLogger
} as unknown as Logger;

/** A structured log argument flattened to one line, the way a terminal reads it. */
function readable(value: unknown): unknown {
    return typeof value === "object" && value !== null ? JSON.stringify(value) : value;
}
