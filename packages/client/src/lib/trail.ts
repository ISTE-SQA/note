import { connection } from "@/lib/connection";
import { reachability } from "@/state/reachability";
import { watch } from "vue";

/**
 * The last few minutes of what this window thought, as a list.
 *
 * A snapshot answers "what is wrong now" and almost never answers "what happened". Every connection
 * fault reported here has turned on an *order of events* — the probe got through before the socket
 * did, the copy answered after the network came back, a request was given two seconds because
 * something else had failed a moment earlier — and none of that survives in a panel that only shows
 * the present. The main process keeps a ring of its own log for the same reason; this is the window's
 * half of it.
 *
 * Deliberately tiny and deliberately strings: it is read by a person, in a bug report, next to the
 * app's log lines, and anything cleverer would need explaining to be useful there.
 */

const limit = 120;
const started = Date.now();
const entries: { at: number; what: string }[] = [];

/** Records something worth seeing in order. */
export function trail(what: string): void {
    entries.push({ at: Date.now(), what });
    if (entries.length > limit) {
        entries.shift();
    }
}

/** Oldest first, stamped with seconds since this window loaded. */
export function trailLines(): string[] {
    return entries.map(({ at, what }) => `+${((at - started) / 1000).toFixed(1)}s  ${what}`);
}

/**
 * Watches the two things the whole question is made of.
 *
 * Started at module load rather than from a component, because a window that only records while a
 * settings dialog is open records nothing: the fault has always happened before anybody thinks to go
 * looking for the panel.
 */
watch(reachability, (now, before) => trail(`reachability ${before} -> ${now}`), { flush: "sync" });
watch(connection.state, (now, before) => trail(`socket ${before} -> ${now}`), { flush: "sync" });
trail("window loaded");
