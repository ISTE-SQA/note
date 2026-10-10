/**
 * What the socket and the VPN do while the Android app is off the screen (ADR 0211), as one rule.
 *
 * Pure, because it is the one piece of `core.ts`'s away handling with a decision in it, and the
 * decision has three callers that each have a reason to keep the network: nobody (the app is in
 * front), a background pass (a WorkManager job, the one time Android lets a cached app use the
 * network), and a file being saved (a foreground service, which Android keeps alive and online).
 */
export interface AwayState {
    /** Nobody has the app on the screen. */
    away: boolean;
    /** The connection's cost allows background work (`networkAllowed` in `core.ts`). */
    allowed: boolean;
    /** A background pass is running. */
    passing: boolean;
    /** A download the person started is being copied out of this origin (`DownloadService.kt`). */
    downloading: boolean;
    /** The VPN's five minutes since leaving the screen are up. */
    idleDue: boolean;
}

export interface AwayHolds {
    /** Whether the sync socket is held down. */
    socket: boolean;
    /** Why the VPN is held down, if it is. */
    vpn: "metered" | "idle" | undefined;
}

/**
 * **A download keeps the VPN, and not the socket.**
 *
 * A file saved from the app is read through this origin, and when the copy does not hold it the
 * origin forwards the read to the server — through the tunnel, for a server that is only reachable
 * through it. Holding the tunnel down five minutes after the app left the screen, or at once on a
 * metered connection, cut that read off half way, and the phone's Downloads got half a file. A
 * download is something the person asked for, like a page a window opens, so the metered rule does not
 * hold it back either ("what a window asks for itself is never held back", `core.ts`).
 *
 * The socket is another matter: it carries pushed rows, which are not what a download needs, so it
 * stays where the pass rule puts it.
 */
export function awayHolds(state: AwayState): AwayHolds {
    const kept = state.passing || state.downloading;
    const idle = state.away && !kept && state.idleDue;
    return {
        socket: !state.allowed || (state.away && !state.passing),
        vpn: !state.allowed && !state.downloading ? "metered" : idle ? "idle" : undefined
    };
}
