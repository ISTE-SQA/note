import type { ContainerContext } from "@note/plugin-api";
import { watch } from "vue";

/**
 * Saying that a mail has been read, from whichever view is showing it.
 *
 * Opening a message is the gesture; this is what the gesture sends. The work is the service's — it
 * flags `\Seen` on the server and then writes `seen` onto our copy — so there is deliberately no local
 * edit here: the bold row goes out when the container change arrives, which is the same path a mail
 * read on somebody's phone would come back through.
 *
 * **Fire and forget, and never on screen.** Nothing the reader is doing waits for this, and a failure
 * is not something they asked for or can act on. A bar over a mail they can otherwise read perfectly
 * well, saying that a flag did not travel, would be the loudest possible way to report the quietest
 * possible problem.
 *
 * Three guards, because the callers are views that reload whenever anything under them changes:
 *
 * - **in flight**, so a thread whose messages arrive in three batches sends one call, not three;
 * - **refused**, so a reader with `view` on somebody else's mailbox — who may not write the flag —
 *   asks once and then stops, rather than once per reload for as long as the tab is open;
 * - **failed**, so a call that failed for any other reason waits a minute before it is sent again.
 *
 * Only a 403 is a refusal. It used to be any failure, which made one dropped connection — the
 * desktop app waking from sleep, the mail service restarting during a deploy, an IMAP server slow
 * to answer — permanent for that conversation until the page was reloaded. The folder view is the
 * page that is never reloaded, and it asks by the thread's id where a mail opened on its own asks by
 * the message's, so the one could stay stuck while the other went on working.
 *
 * **With no server, it waits for one** rather than for a minute. The shell refuses a call it knows
 * cannot reach the server by throwing on the spot, and that throw used to escape this function
 * altogether: a thread opened offline showed "This needs the server, and this machine cannot reach
 * it." *in place of the mail* (2026-11-06), and the mail stayed unread upstream until the page was
 * reloaded. Now that throw is caught as a failure like any other, so every failure is one of the three above, and
 * one that happened because the machine is offline is asked again the moment it is online.
 *
 * There is no "already done" set on purpose. What stops the second call is the config the first one
 * wrote: callers ask only when something in front of them is still unseen, so a later message
 * arriving unread in an open thread is asked for again, which is right.
 */
const inFlight = new Map<string, Promise<unknown>>();
const refused = new Set<string>();
const failedAt = new Map<string, number>();

/** How long a call that failed for a reason other than permission waits before it is sent again. */
export const RETRY_AFTER_MS = 60_000;

/** Containers waiting for the network to come back, and how to stop waiting. */
const waiting = new Map<string, () => void>();

export function markRead(ctx: ContainerContext, containerId: string, now: () => number = Date.now): void {
    if (inFlight.has(containerId) || refused.has(containerId) || waiting.has(containerId)) {
        return;
    }
    const failed = failedAt.get(containerId);
    if (failed !== undefined && now() - failed < RETRY_AFTER_MS) {
        return;
    }
    let asked: Promise<unknown>;
    try {
        asked = ctx.rpc({ containerId, action: "read" });
    } catch (error) {
        // Offline, the shell refuses before there is a promise to catch.
        asked = Promise.reject(error);
    }
    const call = asked
        .then(() => failedAt.delete(containerId))
        .catch((error: unknown) => {
            if ((error as { status?: unknown } | null)?.status === 403) {
                refused.add(containerId);
            } else if (!whenOnline(ctx, containerId, now)) {
                failedAt.set(containerId, now());
            }
            ctx.log.debug("could not mark this mail read", { error: String(error) });
        })
        .finally(() => inFlight.delete(containerId));
    inFlight.set(containerId, call);
}

/**
 * Asks again once this machine can reach the server, when it cannot now. Answers whether it is
 * waiting — `false` when the shell says it is online, so the failure was something else.
 */
function whenOnline(ctx: ContainerContext, containerId: string, now: () => number): boolean {
    const reachability = ctx.core?.reachability;
    if (!reachability || reachability.value === "online") {
        return false;
    }
    const stop = watch(reachability, (reach) => {
        if (reach !== "online") {
            return;
        }
        release();
        failedAt.delete(containerId);
        markRead(ctx, containerId, now);
    });
    const release = (): void => {
        stop();
        waiting.delete(containerId);
    };
    waiting.set(containerId, release);
    // A view that goes before the network comes back takes its wait with it.
    ctx.onDispose?.(release);
    return true;
}
