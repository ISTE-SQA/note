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
 * **And it outlives the window.** A wait for the network belongs to the view that started it, so a
 * mail read on a train in a window closed before the train arrived was never marked anywhere. Every
 * one still owed is written down in this browser ({@link owed}) and asked for again by the next mail
 * view to open here once there is a server ({@link settleOwed}) — the folder listing does it on the way
 * in. In `localStorage`, like the chat plugin's unsent prompts: a fact about this machine's last few
 * minutes offline, not worth a row on the server, and harmless if it is lost — the mail stays bold.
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

/** Whether this window has looked for reads an earlier one left owing ({@link settleOwed}). */
let looked = false;

/** Containers waiting for the network to come back, and how to stop waiting. */
const waiting = new Map<string, () => void>();

/**
 * Marks a mail read once it has been looked at — at most one request in flight per mail, and none for
 * one the server refused.
 */
export function markRead(ctx: ContainerContext, containerId: string, now: () => number = Date.now): void {
    if (!looked) {
        // The first mail opened in this window also settles what an earlier one left owing.
        looked = true;
        settleOwed(ctx, now);
    }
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
        .then(() => {
            failedAt.delete(containerId);
            settled(ctx, containerId);
        })
        .catch((error: unknown) => {
            const status = (error as { status?: unknown } | null)?.status;
            if (status === 403 || status === 404) {
                refused.add(containerId);
                settled(ctx, containerId);
            } else {
                if (!whenOnline(ctx, containerId, now)) {
                    failedAt.set(containerId, now());
                }
                owe(ctx, containerId, now());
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

// --- what is owed, across windows ----------------------------------------------------------------

/** How long a read is kept owing. A mail somebody read a week ago offline is not worth a flag now. */
export const OWED_FOR_MS = 7 * 24 * 60 * 60 * 1000;
/** A ceiling, so a long offline stretch through a busy inbox does not grow the key without bound. */
const MOST_OWED = 500;

function owedKey(ctx: ContainerContext): string {
    return `note.mail.owedReads.${ctx.platform?.user?.id ?? "anonymous"}`;
}

/** The reads still owed here: container id → when it was read. Defensive, as every storage read is. */
export function owed(ctx: ContainerContext): Record<string, number> {
    try {
        const raw = JSON.parse(globalThis.localStorage?.getItem(owedKey(ctx)) ?? "{}") as unknown;
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
            return {};
        }
        return Object.fromEntries(
            Object.entries(raw as Record<string, unknown>).filter(
                (entry): entry is [string, number] => typeof entry[1] === "number"
            )
        );
    } catch {
        return {};
    }
}

function store(ctx: ContainerContext, entries: Record<string, number>): void {
    try {
        const kept = Object.entries(entries)
            .sort(([, left], [, right]) => right - left)
            .slice(0, MOST_OWED);
        if (kept.length === 0) {
            globalThis.localStorage?.removeItem(owedKey(ctx));
        } else {
            globalThis.localStorage?.setItem(owedKey(ctx), JSON.stringify(Object.fromEntries(kept)));
        }
    } catch {
        // A private window or a full quota: the read is still waited for while this view lives.
    }
}

function owe(ctx: ContainerContext, containerId: string, at: number): void {
    store(ctx, { ...owed(ctx), [containerId]: at });
}

function settled(ctx: ContainerContext, containerId: string): void {
    const entries = owed(ctx);
    if (containerId in entries) {
        delete entries[containerId];
        store(ctx, entries);
    }
}

/**
 * Asks for every read still owed from an earlier window — now if there is a server, when there is
 * one if not. Old ones are dropped unasked.
 */
export function settleOwed(ctx: ContainerContext, now: () => number = Date.now): void {
    const entries = owed(ctx);
    const fresh = Object.fromEntries(Object.entries(entries).filter(([, at]) => now() - at < OWED_FOR_MS));
    if (Object.keys(fresh).length !== Object.keys(entries).length) {
        store(ctx, fresh);
    }
    for (const containerId of Object.keys(fresh)) {
        markRead(ctx, containerId, now);
    }
}
