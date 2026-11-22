import type { PluginContext } from "@note/plugin-api";

/**
 * The plugin's one context, held for the whole module graph.
 *
 * A singleton rather than a parameter threaded through every function, and that is the shape this
 * code already had when it was `client/src/state/agent.ts`: there is exactly one chat plugin in a
 * page, one conversation cache, and one socket. What changed is where the platform comes from — an
 * import before, a handed-over {@link PluginContext} now (ADR 0052) — and that is the whole of the
 * difference between a view compiled into the shell and one delivered as a bundle.
 *
 * Its own module because two things need it that cannot import each other: the conversation state and
 * the two small caches beneath it.
 */
let context: PluginContext | undefined;

/** Holds the plugin's context for everything here; called once, on activation. */
export function bindChat(ctx: PluginContext): void {
    context = ctx;
}

/** Whether the plugin has been activated — for the handful of computeds that may be read before. */
export function bound(): boolean {
    return context !== undefined;
}

/** The plugin's context. Throws when the plugin has not been activated yet. */
export function platform(): PluginContext {
    if (!context) {
        throw new Error("the chat plugin was used before it was activated");
    }
    return context;
}

/** The shell's logger, through the context. */
export const logger = {
    warn: (message: string, error?: unknown) => platform().log.warn(message, { error: describeError(error) }),
    debug: (message: string, error?: unknown) => platform().log.debug(message, { error: describeError(error) })
};

/** An error as one line for a toast: its message, or the value itself. */
export function describeError(error: unknown): string {
    return error instanceof Error ? error.message : String(error ?? "");
}
