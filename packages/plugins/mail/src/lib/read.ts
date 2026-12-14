import type { ContainerContext } from "@note/plugin-api";
import { reactive, watch } from "vue";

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
 *
 * **Drawn read at once** ({@link readHere}, 2026-12-14). The service flags upstream before it writes
 * our copy, which is right for the copy and means the bold row waited for a fresh IMAP login, a
 * `STORE`, a write per message and a recount before anything was pushed — seconds against a real
 * server, and the reader had long since clicked the next mail. So this tab draws what it has asked
 * for as read the moment it asks, and stops claiming it once the server's own rows have had time to
 * arrive; a refusal, or giving up, takes the claim back at once and the row is bold again.
 *
 * **And a failure is asked again by itself** (2026-12-14). It used to wait for the view to ask again,
 * and a conversation on screen asks only when something under it changes — so the call that failed
 * because a phone had just woken from a notification tap, with the shell still calling itself online,
 * was never sent again while that mail stayed open.
 */
const inFlight = new Map<string, Promise<unknown>>();
const refused = new Set<string>();
const failedAt = new Map<string, number>();

/** How long a call that failed for a reason other than permission waits before it is sent again. */
export const RETRY_AFTER_MS = 60_000;

/**
 * When a failed call is sent again without anybody asking, after each failure in a row. Short at
 * first, because the common failure is the first request after a phone wakes; then the minute
 * {@link RETRY_AFTER_MS} keeps anyway. After the last one the read is left owed for the next view.
 */
export const RETRY_SCHEDULE_MS = [2_000, 5_000, 15_000, 60_000, 60_000] as const;
/** Failures in a row per container, and the timer that will ask again. */
const retries = new Map<
    string,
    { count: number; timer: ReturnType<typeof setTimeout> | undefined; fire?: () => void }
>();

/**
 * How long a container this tab asked about is still drawn read after the service said yes. By then
 * the rows the service wrote have been pushed here, and they are the truth — including a mail marked
 * unread again on another device, which the mirror brings back (`mirror/flags.ts`).
 */
export const HELD_AFTER_MS = 10_000;

/**
 * Containers drawn read in this tab before the server has said so: id → how many asks hold it.
 * Reactive, so a list drawing rows from it redraws the moment a mail is opened beside it.
 */
const held = reactive(new Map<string, number>());

/**
 * Whether this tab has asked for a container to be read and is still drawing it that way.
 *
 * A row is bold when its own data says unread **and** this says no: the data catches up a moment
 * later, and this is what covers the moment.
 */
export function readHere(containerId: string): boolean {
    return (held.get(containerId) ?? 0) > 0;
}

/**
 * Draws `ids` as read until the returned function is called. Counted, so two asks covering the same
 * mail — the list and the conversation it opened — each take back only their own.
 */
function hold(ids: Iterable<string>): () => void {
    const taken = [...new Set(ids)];
    for (const id of taken) {
        held.set(id, (held.get(id) ?? 0) + 1);
    }
    let released = false;
    return () => {
        if (released) {
            return;
        }
        released = true;
        for (const id of taken) {
            const left = (held.get(id) ?? 1) - 1;
            if (left > 0) {
                held.set(id, left);
            } else {
                held.delete(id);
            }
        }
    };
}

/**
 * Draws `ids` read while `call` runs — the menu's "Mark as read", which is awaited and reported
 * because somebody asked for it, and should still not wait for IMAP before the row goes thin. Kept
 * for {@link HELD_AFTER_MS} after it succeeds; taken back at once when it fails.
 */
export async function drawnRead<T>(ids: readonly string[], call: () => Promise<T>): Promise<T> {
    const release = hold(ids);
    try {
        const answer = await call();
        setTimeout(release, HELD_AFTER_MS);
        return answer;
    } catch (error) {
        release();
        throw error;
    }
}

/** What a caller says about the mail it is marking, beyond its id. */
export interface MarkReadOptions {
    /** The clock, for tests. */
    now?: () => number;
    /**
     * Other containers this read makes read, drawn so at once: the messages of a conversation, whose
     * rows in a folder are links to them rather than to the conversation.
     */
    covers?: readonly string[];
}

/** Whether this window has looked for reads an earlier one left owing ({@link settleOwed}). */
let looked = false;

/** Containers waiting for the network to come back, and how to stop waiting. */
const waiting = new Map<string, () => void>();

/**
 * Marks a mail read once it has been looked at — at most one request in flight per mail, and none for
 * one the server refused. Drawn read in this tab from this moment ({@link readHere}).
 */
export function markRead(ctx: ContainerContext, containerId: string, options: MarkReadOptions = {}): void {
    const now = options.now ?? Date.now;
    if (!looked) {
        // The first mail opened in this window also settles what an earlier one left owing.
        looked = true;
        settleOwed(ctx, now);
    }
    if (refused.has(containerId)) {
        return;
    }
    const failed = failedAt.get(containerId);
    const due = failed === undefined || now() - failed >= RETRY_AFTER_MS;
    const retry = retries.get(containerId);
    if (retry?.timer && retry.fire && due) {
        // A view asking again once the minute is over is not made to wait for the schedule.
        retry.fire();
        return;
    }
    if (inFlight.has(containerId) || waiting.has(containerId) || retry?.timer) {
        // Already being asked for. What it covers now may be more than it did — a message that
        // arrived in the open conversation — and that is drawn read with the rest.
        releaseAfter(hold([containerId, ...(options.covers ?? [])]), inFlight.get(containerId));
        return;
    }
    if (!due) {
        return;
    }
    ask(ctx, containerId, now, hold([containerId, ...(options.covers ?? [])]));
}

/**
 * Lets a {@link hold} go once `call` has settled and the service's rows have had {@link HELD_AFTER_MS}
 * to arrive — or at once when there is no call to wait for.
 */
function releaseAfter(release: () => void, call: Promise<unknown> | undefined): void {
    const later = (): void => void setTimeout(release, HELD_AFTER_MS);
    if (call) {
        void call.then(later, later);
    } else {
        later();
    }
}

/** The request itself, and what each of its answers means for the next one. */
function ask(ctx: ContainerContext, containerId: string, now: () => number, release: () => void): void {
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
            retries.delete(containerId);
            settled(ctx, containerId);
            setTimeout(release, HELD_AFTER_MS);
        })
        .catch((error: unknown) => {
            afterFailure(ctx, containerId, error, now, release);
        })
        .finally(() => inFlight.delete(containerId));
    inFlight.set(containerId, call);
}

/** A call that did not succeed: refused for good, waiting for the network, or asked again shortly. */
function afterFailure(
    ctx: ContainerContext,
    containerId: string,
    error: unknown,
    now: () => number,
    release: () => void
): void {
    ctx.log.debug("could not mark this mail read", { error: String(error) });
    const status = (error as { status?: unknown } | null)?.status;
    if (status === 403 || status === 404) {
        refused.add(containerId);
        retries.delete(containerId);
        settled(ctx, containerId);
        // Not ours to mark: the row goes back to saying what the mailbox says.
        release();
        return;
    }
    owe(ctx, containerId, now());
    if (whenOnline(ctx, containerId, now, release)) {
        return;
    }
    failedAt.set(containerId, now());
    const count = (retries.get(containerId)?.count ?? 0) + 1;
    const delay = RETRY_SCHEDULE_MS[count - 1];
    if (delay === undefined) {
        // Given up in this window. Owed, so the next view to open here asks again; until then the
        // row says what the mailbox says, which is still unread.
        retries.set(containerId, { count, timer: undefined });
        release();
        return;
    }
    const fire = (): void => {
        clearTimeout(timer);
        retries.set(containerId, { count, timer: undefined });
        failedAt.delete(containerId);
        ask(ctx, containerId, now, release);
    };
    const timer = setTimeout(fire, delay);
    retries.set(containerId, { count, timer, fire });
    // A view that goes takes its retries with it; what is owed is still written down.
    ctx.onDispose?.(() => {
        if (retries.get(containerId)?.timer === timer) {
            clearTimeout(timer);
            retries.delete(containerId);
            release();
        }
    });
}

/**
 * Asks again once this machine can reach the server, when it cannot now. Answers whether it is
 * waiting — `false` when the shell says it is online, so the failure was something else.
 */
function whenOnline(ctx: ContainerContext, containerId: string, now: () => number, hold: () => void): boolean {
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
        ask(ctx, containerId, now, hold);
    });
    const release = (): void => {
        stop();
        waiting.delete(containerId);
    };
    waiting.set(containerId, release);
    // A view that goes before the network comes back takes its wait with it — and its claim that the
    // mail is read: what is owed is written down, and the next view asks.
    ctx.onDispose?.(() => {
        if (waiting.has(containerId)) {
            release();
            hold();
        }
    });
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
        markRead(ctx, containerId, { now });
    }
}
