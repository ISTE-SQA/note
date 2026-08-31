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

interface Bridge {
    desktop?: boolean;
    record?: (line: string) => void;
}

/**
 * Records something worth seeing in order — here, and in the application's own log.
 *
 * The second half is the point. What the window believed and what the app was doing are two halves of
 * every fault in this area, and they lived in two places: one of them a browser console nobody has
 * open on the machine where it happens. In the app's log they are interleaved on one clock, in the
 * file somebody is already being asked for.
 */
export function trail(what: string): void {
    entries.push({ at: Date.now(), what });
    if (entries.length > limit) {
        entries.shift();
    }
    const note = (globalThis as { note?: Bridge }).note;
    if (note?.desktop === true && typeof note.record === "function") {
        try {
            note.record(what);
        } catch {
            // An app too old to have this, or a bridge that has gone. Neither is worth a failure in
            // the thing whose whole job is to make failures explicable.
        }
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
