import type { ContainerContext } from "@note/plugin-api";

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
 * There is no "already done" set on purpose. What stops the second call is the config the first one
 * wrote: callers ask only when something in front of them is still unseen, so a later message
 * arriving unread in an open thread is asked for again, which is right.
 */
const inFlight = new Map<string, Promise<unknown>>();
const refused = new Set<string>();
const failedAt = new Map<string, number>();

/** How long a call that failed for a reason other than permission waits before it is sent again. */
export const RETRY_AFTER_MS = 60_000;

export function markRead(ctx: ContainerContext, containerId: string, now: () => number = Date.now): void {
    if (inFlight.has(containerId) || refused.has(containerId)) {
        return;
    }
    const failed = failedAt.get(containerId);
    if (failed !== undefined && now() - failed < RETRY_AFTER_MS) {
        return;
    }
    const call = ctx
        .rpc({ containerId, action: "read" })
        .then(() => failedAt.delete(containerId))
        .catch((error: unknown) => {
            if ((error as { status?: unknown } | null)?.status === 403) {
                refused.add(containerId);
            } else {
                failedAt.set(containerId, now());
            }
            ctx.log.debug("could not mark this mail read", { error: String(error) });
        })
        .finally(() => inFlight.delete(containerId));
    inFlight.set(containerId, call);
}
