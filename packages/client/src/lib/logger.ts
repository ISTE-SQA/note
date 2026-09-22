/* eslint-disable no-console */

/**
 * The browser's logging channel. It exists so that `no-console` can stay an error everywhere else:
 * every diagnostic goes through here, which gives one place to add levels, silencing in production,
 * or shipping to the server later.
 */
const enabled = import.meta.env.DEV;

export const logger = {
    debug(...args: unknown[]): void {
        if (enabled) {
            console.debug("[note]", ...args);
        }
    },
    info(...args: unknown[]): void {
        if (enabled) {
            console.info("[note]", ...args);
        }
    },
    warn(...args: unknown[]): void {
        console.warn("[note]", ...args);
    },
    error(...args: unknown[]): void {
        console.error("[note]", ...args);
    },
    /**
     * A line that is written in production too, as it is: diagnostics somebody may be asked to send,
     * like the launch timeline (`boot-timeline.ts`). Sparing by contract — one line a load, not a
     * stream — because nothing else here is silenced for it.
     */
    report(line: string): void {
        console.info(line);
    }
};
