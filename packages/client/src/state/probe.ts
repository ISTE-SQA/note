import { api } from "@/state/auth";
import { logger } from "@/lib/logger";
import { reachability } from "@/state/reachability";

/**
 * Asking, on a timer, so that being offline is something the window notices rather than discovers.
 *
 * **The gap this closes.** Until now the shell learned it was offline from a header on a request it
 * happened to make — and a window nobody is touching makes none. So a laptop carried out of range sat
 * there looking connected until somebody clicked something, and the first thing they clicked was the
 * thing that waited. Reported exactly that way: "without me clicking on anything, it does not even
 * detect offline after 30s".
 *
 * The socket cannot answer this on its own, and the reason is worth stating: when new connections are
 * dropped but established ones keep flowing, the sync socket is **genuinely alive**. It answers every
 * heartbeat, truthfully, while nothing else on the machine can reach the server. The socket is not the
 * product's connection, it is *a* connection.
 *
 * ### Recovery, which is the same question backwards
 *
 * Coming back was slow for the same reason. `answeringOffline` is only cleared by an answer that does
 * not carry the header, so a window with nothing to ask stayed offline long after the network
 * returned — the socket's own backoff had climbed to thirty seconds by then, and in the case above the
 * socket never dropped at all and so never reconnected. Asking more often while offline than while
 * online is therefore not a tuning choice: **the interesting question changes**. Online, this is a
 * smoke alarm. Offline, somebody is waiting.
 *
 * Only while the window is visible. A hidden window is not being read, its timers are throttled by the
 * runtime anyway, and the first thing that happens when somebody looks at it again is a probe —
 * `visibilitychange` runs one immediately, so returning to a window is never a wait.
 */

/** How often to ask while everything looks well. Cheap enough to be frequent, rare enough to be free. */
const whenOnlineMs = 8_000;
/** And while it does not. Somebody is waiting for this one. */
const whenOfflineMs = 4_000;
/**
 * How long one probe may take before it is abandoned.
 *
 * **Not decoration.** A stalled network is one where a request neither answers nor fails, and in a
 * browser there is nothing between this and the socket to give up on it — the desktop app has its own
 * deadline for this path, a browser has none. Without this the first probe into a stalled network
 * would never settle, `asking` would stay true for ever and the timer chain would stop on the one
 * occasion it exists for.
 */
const patienceMs = 3_000;

let timer: ReturnType<typeof setTimeout> | undefined;
let asking = false;

/**
 * `/api/health`, which is the only route that answers this question without asking another.
 *
 * Unauthenticated, tiny, and answered by the platform before it does any work — so a probe cannot be
 * confused by a session that has expired, and cannot itself become the slow request it exists to find.
 * The desktop app gives this path a deadline of its own for the same reason.
 *
 * The **answer is discarded**. What matters is the header the desktop app puts on the way past, which
 * `ApiClient` reads on every response including a failure, and which is what `reachability` is built
 * from. In a browser there is no header and no local copy, so this does nothing but cost a request
 * every fifteen seconds — the socket is the whole of the answer there.
 */
async function ask(): Promise<void> {
    if (asking) {
        return;
    }
    asking = true;
    try {
        await api.request("/api/health", { signal: AbortSignal.timeout(patienceMs) });
    } catch (error) {
        // Expected, and not worth a warning: offline this is a 503 the desktop app wrote itself, and
        // in a browser it is a network error. Both have already said what they had to say — in the
        // header, or by there being no header at all.
        logger.debug("the reachability probe did not get through", error);
    } finally {
        asking = false;
    }
}

function schedule(): void {
    clearTimeout(timer);
    const wait = reachability.value === "offline" ? whenOfflineMs : whenOnlineMs;
    timer = setTimeout(() => {
        // A hidden window keeps its rhythm but asks nothing: nobody is reading the answer, and the
        // runtime throttles this timer anyway. `visibilitychange` is what makes the wait irrelevant.
        if (document.visibilityState !== "visible") {
            schedule();
            return;
        }
        void ask().then(schedule);
    }, wait);
}

/** Starts asking. Idempotent, and returns the way to stop. */
export function watchReachability(): () => void {
    stop();
    // Not immediately: the shell has just made a dozen requests of its own, every one of which
    // carried the same answer. This is for the quiet that follows.
    schedule();

    const onVisible = (): void => {
        if (document.visibilityState !== "visible") {
            return;
        }
        // A window being looked at again is the moment its state is most likely to be stale and most
        // certainly being read. Ask now, then resume the ordinary rhythm.
        void ask().then(schedule);
    };
    document.addEventListener("visibilitychange", onVisible);

    return () => {
        document.removeEventListener("visibilitychange", onVisible);
        stop();
    };
}

function stop(): void {
    clearTimeout(timer);
    timer = undefined;
}
