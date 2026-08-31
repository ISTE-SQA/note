/* eslint-disable no-console */

/**
 * The browser's logging channel. It exists so that `no-console` can stay an error everywhere else:
 * every diagnostic goes through here, which gives one place to add levels, silencing in production,
 * or shipping to the server later.
 */
/**
 * On in development, and on anywhere if somebody asks.
 *
 * `localStorage.noteDebug = "1"` in the console, then reload. It exists because the packaged desktop
 * app is a production build wherever a fault is actually happening, and "reproduce it in the dev
 * server" is not a thing that can be asked of somebody whose network is the variable. Read once, at
 * module load: a logger that consults storage on every call is a logger nobody can afford to leave in.
 */
const enabled = import.meta.env.DEV || readDebugFlag();

function readDebugFlag(): boolean {
    try {
        return globalThis.localStorage?.getItem("noteDebug") === "1";
    } catch {
        // A window with storage blocked. Not being able to ask for logging is not an error.
        return false;
    }
}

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
    }
};
