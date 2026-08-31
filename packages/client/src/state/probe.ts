import { answeringOffline } from "@/lib/api";
import { api } from "@/state/auth";
import { connection } from "@/lib/connection";
import { logger } from "@/lib/logger";
import { reachability } from "@/state/reachability";
import { trail } from "@/lib/trail";
import { ref, type Ref } from "vue";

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
 *
 * ### The socket, which is the other half of coming back
 *
 * Clearing the offline mark is not on its own enough to say online: `reachability` also asks the sync
 * socket, and a socket that has been failing for a minute is somewhere on a backoff ladder that ends
 * at thirty seconds. So a window could have **proof** the server was answering — this probe, gone
 * through and back — and go on showing a red dot for another half minute while a timer somewhere
 * counted down to an attempt. Reported as "when it starts online and transitions to offline, even
 * after waiting for 2min it does not reconnect automatically", and the asymmetry in that report is
 * the ladder itself: a window that has only just started has climbed one or two rungs and comes back
 * in a second, and one that has been offline a while is at the top of it.
 *
 * A backoff is a guess about when the network might be back. An answer is not a guess, so this is the
 * third thing that empties the ladder — see the two beside it at the foot of `connection.ts`.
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
 *
 * A backstop, and therefore **longer than the deadline the desktop app puts on the same request**: the
 * answer this is waiting for is often the app's own, saying it could not get through, and a window
 * that hangs up before that arrives learns nothing at all. Nobody is waiting on this one, so patience
 * costs nothing here — it is the requests a person made that must not wait.
 *
 * Twenty-five seconds, which is generous on purpose. The app's own deadline for this request *grows*
 * the longer it has been failing, because a server behind a tunnel that has just come back is slow on
 * its first request and cutting that one off is how an app stays offline in front of a working
 * network. This number has to be comfortably above the longest of those, or the window hangs up
 * before the answer it is waiting for exists.
 */
const patienceMs = 25_000;

let timer: ReturnType<typeof setTimeout> | undefined;
let asking = false;

/**
 * How the last one went, for the diagnostics report.
 *
 * The probe is the shell's whole answer to "can this machine reach the server", and until this it
 * left no trace: it either changed the dot or it did not, and a window sitting on the wrong answer
 * could not say when it had last asked or what came back. That is exactly the sentence somebody
 * reporting a fault needs to be able to hand over.
 */
export const lastProbe: Ref<{ at: number; ok: boolean; detail?: string } | undefined> = ref(undefined);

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
        // Through, and *not* out of the local copy: this window has just been handed something by the
        // server itself. Nothing else in the shell knows that as certainly, so it is worth spending
        // on the socket as well — `reconnectNow` does nothing when one is open or being opened, which
        // is what keeps this from becoming a retry every four seconds.
        lastProbe.value = { at: Date.now(), ok: true, ...(answeringOffline.value && { detail: "from the copy" }) };
        trail(answeringOffline.value ? "probe answered from the copy" : "probe answered by the server");
        if (!answeringOffline.value) {
            connection.reconnectNow("this machine has just had an answer from the server");
        }
    } catch (error) {
        lastProbe.value = { at: Date.now(), ok: false, detail: error instanceof Error ? error.message : String(error) };
        trail(`probe failed: ${error instanceof Error ? error.message : String(error)}`);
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
