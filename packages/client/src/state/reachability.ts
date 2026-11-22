import { answeringOffline } from "@/lib/api";
import { connection } from "@/lib/connection";
import { desktopServerSocket } from "@/lib/desktop-server";
import { computed, type ComputedRef } from "vue";
import type { Reachability } from "@note/plugin-api";

/**
 * Whether this window is talking to the server, as one answer the whole shell can read.
 *
 * There were two signals and no statement. `connection.state` is the socket's — five values, about a
 * WebSocket rather than about the product — and `answeringOffline` is set by the desktop app's own
 * header on the last response that came out of the local copy (ADR 0041). Each is true about
 * something, neither is the thing a person wants to know, and until now nothing in the shell said it
 * out loud: somebody working offline found out from a 503 in the console.
 *
 * The two disagree in both directions, which is why this is a computed and not a rename:
 *
 * - **The socket can be open while answers come from this machine.** It is opened once and reconnects
 *   on a backoff, so there is a window after the network goes where it has not noticed yet.
 * - **The socket can be shut while the server is perfectly reachable** — the first moments of a load,
 *   a deploy, a laptop lid. Reading the socket alone would call all of those "offline", and an
 *   indicator that cries offline on every reconnect is one people learn to ignore.
 *
 * So the copy answering is the strong signal and the socket is the weak one, and "connecting" is its
 * own state rather than either.
 */
export type { Reachability };

/**
 * The shell's one answer to "am I talking to the server?", derived as the comment above explains: the
 * copy answering wins, and the socket only tells connected from connecting.
 */
export const reachability: ComputedRef<Reachability> = computed(() => {
    // The desktop app has said, in a header on the last answer, that it served it out of the copy.
    // Nothing else in the product knows this as certainly, so it wins.
    if (answeringOffline.value) {
        return "offline";
    }
    /*
     * **In the desktop app the window's socket answers a different question.** It ends in the main
     * process and stays open through anything, so reading it here said "Connected" while the app's
     * own socket to the server had been dead for minutes — sync stopped, presence stopped, the agent
     * unreachable, and every request still answered because HTTP was fine.
     *
     * So when the app can say, it is the one that is asked. `connecting` rather than `offline`,
     * because that is exactly what it is: the server is reachable, and this machine is in the middle
     * of getting its live half back. Undefined — a browser, or an installation that forwards the
     * socket — falls through to the window's own, which is the right answer for both.
     */
    if (desktopServerSocket.value === false) {
        return "connecting";
    }
    if (connection.state.value === "open") {
        return "online";
    }
    if (connection.state.value === "closed") {
        return "offline";
    }
    /*
     * Between the two: `idle`, `connecting`, `reconnecting`. A single dropped frame is a moment's gap,
     * and crying offline over it is how an indicator earns being ignored — but `reconnecting` is the
     * same word for the first attempt and the fortieth, so waiting for `closed` would leave an amber
     * dot on a laptop that has been shut since lunchtime.
     *
     * `looksOffline` is the connection's own answer to that, on a short timer rather than a count of
     * failures — because connecting into a network that has vanished does not fail, it hangs.
     */
    return connection.looksOffline.value ? "offline" : "connecting";
});

/** What the indicator says when somebody points at it. */
export const reachabilityLabel: ComputedRef<string> = computed(() => {
    if (reachability.value === "online") {
        return "Connected";
    }
    if (reachability.value === "connecting") {
        // Said in terms of what is missing, because "reconnecting" beside a working window is a
        // sentence people read as meaningless.
        return desktopServerSocket.value === false ? "Reconnecting — live updates are paused" : "Reconnecting…";
    }
    // Deliberately about *this machine* rather than about the server, because that is what is known:
    // the server may be perfectly well and unreachable from here.
    return answeringOffline.value
        ? "Offline — showing this machine's copy, and changes are queued"
        : "Offline — cannot reach the server";
});
