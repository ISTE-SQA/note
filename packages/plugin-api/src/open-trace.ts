/**
 * A step of **opening something from a notification**, said from inside a plugin (2026-10-13).
 *
 * "Tapping a notification sometimes takes very long" has a dozen candidates on the way — the list
 * fetched again, the container and its ancestors looked up, a workspace switched, a plugin loaded and
 * mounted, the room or folder listed, the message found — and only some of them are the shell's. The
 * shell keeps a timeline of each open (`lib/open-trace.ts` in the client) that a person can copy out
 * of Settings; this is how the plugin's half of the steps gets onto it.
 *
 * An event on `window`, not a call into the shell, so a plugin needs nothing handed to it and a mark
 * made when no open is being traced costs one dispatch and is dropped. `finish` says the target is on
 * screen ("shown") or will not be ("failed"), which ends the timeline.
 */
export function traceOpen(name: string, detail?: unknown, finish?: "shown" | "failed"): void {
    if (typeof window === "undefined") {
        return;
    }
    window.dispatchEvent(new CustomEvent(OPEN_TRACE_EVENT, { detail: { name, detail, finish } }));
}

/** The event {@link traceOpen} dispatches on `window`, which the shell listens for. */
export const OPEN_TRACE_EVENT = "note:open-trace";
