import { socketHeld } from "../away.js";
import { app, copy } from "./state.js";

/**
 * When this process may use the network (ADR 0211): whether the connection is metered, whether
 * anybody has the app open, and the background pass a host that is woken rather than kept runs.
 *
 * A module of its own because these three facts decide one thing — whether the socket is up and the
 * background work runs — and each change to one of them is acted on in the same few steps.
 */

/**
 * Whether the connection is metered, as the operating system says (ADR 0211). `null` is a platform
 * that cannot say — macOS, a Linux without NetworkManager — and is treated as not metered: a copy that
 * never fills because nobody could ask is worse than the one bill it might have spared.
 */
let metered: boolean | null = null;

/**
 * Whether the copy may do its **background** work now: the "Everything" walk, the files behind it,
 * and the plugins' code. Off on a metered connection unless the person allowed it, which by default
 * they have not. What a window asks for itself is never held back — somebody opening a page on a
 * phone's data plan wants that page — and neither are the socket's pushed rows, which are the size of
 * the changes and nothing more.
 */
export function backgroundAllowed(): boolean {
    return metered !== true || app.session?.meteredSync() === true;
}

/** What the operating system last said about the connection's cost; `null` where it cannot say. */
export function meteredNow(): boolean | null {
    return metered;
}

/**
 * Whether nobody has the app open (ADR 0211). Only the Android host says so: a desktop's hidden
 * window is still a window somebody expects to be current, while a phone's app off the screen is not.
 */
let away = false;
/** Set while a background pass runs, which is allowed the socket it would otherwise not have. */
let passing = false;

/**
 * Whether this process may use the network at all. With the app off the screen, a metered connection
 * is used for **nothing** — no socket, so no live updates, no refreshes, no outbox — unless the
 * person allowed background syncing on one. Pushed notifications still arrive: Google's connection
 * is the phone's, not this app's, which is what the push was designed for.
 */
export function networkAllowed(): boolean {
    return !away || backgroundAllowed();
}

/**
 * Puts the socket where {@link networkAllowed}, {@link away} and a pass say.
 *
 * **Away, the socket is down except during a pass.** Android takes a cached app's network within
 * seconds of it leaving the screen and freezes it within minutes (ADR 0211), so a socket kept for
 * "live updates" while away is a socket that silently stops; the pass, which runs as a WorkManager job,
 * is the one time the network is really there. Notifications are the push's job, not the socket's.
 */
export function applyAway(): void {
    copy.gateway?.hold(socketHeld({ away, allowed: networkAllowed(), passing }));
}

/**
 * The host says whether the app is on the screen. Leaving it puts the socket down until a pass needs
 * it; coming back undoes that.
 */
export function setAway(value: boolean): void {
    if (value === away) {
        return;
    }
    away = value;
    applyAway();
    if (!away) {
        nudge();
    }
}

/** The host says what the network is. Changes are acted on at once, in both directions. */
export function setMetered(value: boolean | null): void {
    if (value === metered) {
        return;
    }
    const was = backgroundAllowed();
    metered = value;
    const now = backgroundAllowed();
    app.log.info({ metered: value, background: now }, "the connection's cost changed");
    if (was && !now) {
        copy.backfill?.stop("The connection is metered, so it stopped where it was.");
    } else if (!was && now) {
        copy.resumeBackground?.();
    }
    applyAway();
    app.host.broadcast("note:offline-changed");
}

/** Waking up, which is the moment everything on the other side of the gap may be gone. */
export function nudge(): void {
    copy.gateway?.serverAnswered();
}

/** Resolves once `ready()` holds or `until` passes, polling; answers which it was. */
async function waitFor(ready: () => boolean, until: number): Promise<boolean> {
    while (!ready()) {
        if (Date.now() >= until) {
            return false;
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return true;
}

/** What one {@link backgroundPass} got to, for the host's job to report and reschedule by. */
export interface BackgroundPass {
    /**
     * What the pass got to: no copy to work on, nobody signed in (the server ended the session, or
     * never had one), a metered connection the person has not allowed, no server to reach, or done.
     * Only `unreachable` is worth trying again soon.
     */
    outcome: "no-copy" | "signed-out" | "metered" | "unreachable" | "done";
    /** Whether the copying half ran, or was held back by a metered connection (ADR 0211). */
    copied: boolean;
    sent: number;
}

/**
 * One background pass, for a host the operating system wakes rather than keeps (ADR 0211): the
 * Android app's periodic job. The desktop app never calls this — it is running, and its timers are
 * the pass.
 *
 * Connected, then what is waiting is sent, then — where the network allows — the walk and the files
 * run until they finish or `deadline` passes. The pushed rows need nothing: they arrive on the socket
 * the moment it is welcomed, which is the first thing waited for.
 */
export async function backgroundPass(deadline: number): Promise<BackgroundPass> {
    if (!copy.store || !copy.gateway) {
        return { outcome: "no-copy", copied: false, sent: 0 };
    }
    if (!networkAllowed()) {
        return { outcome: "metered", copied: false, sent: 0 };
    }
    // The socket is the pass's for as long as it runs, though the app is off the screen (ADR 0211).
    passing = true;
    try {
        applyAway();
        return await passWithTheNetwork(deadline);
    } finally {
        passing = false;
        applyAway();
    }
}

async function passWithTheNetwork(deadline: number): Promise<BackgroundPass> {
    if (!copy.gateway) {
        return { outcome: "no-copy", copied: false, sent: 0 };
    }
    // No refresh cookie is no socket, however long it is waited for — and it can go while waiting,
    // when the headless window's refresh is refused.
    const signedOut = (): boolean => app.session?.refreshCookie() === undefined;
    if (signedOut()) {
        return { outcome: "signed-out", copied: false, sent: 0 };
    }
    await waitFor(() => copy.gateway?.online === true || signedOut(), Math.min(deadline, Date.now() + 45_000));
    if (copy.gateway?.online !== true) {
        return { outcome: signedOut() ? "signed-out" : "unreachable", copied: false, sent: 0 };
    }
    const waiting = copy.outbox?.count().waiting ?? 0;
    await copy.courier?.drain();
    const sent = Math.max(0, waiting - (copy.outbox?.count().waiting ?? 0));
    const copied = backgroundAllowed();
    if (copied) {
        copy.resumeBackground?.();
        // Given a moment to start, then watched until it stops or the deadline comes.
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        await waitFor(() => copy.backfill?.progress().state !== "running", deadline);
    }
    // Rows pushed in the meantime settle into the index; a few seconds is what a quiet socket needs.
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(5_000, deadline - Date.now()))));
    copy.documents?.flush();
    return { outcome: "done", copied, sent };
}
