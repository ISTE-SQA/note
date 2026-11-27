import { bootMark } from "@/lib/boot-timeline";
import { ApiClient, ApiRequestError } from "@/lib/api";
import { logger } from "@/lib/logger";
import { runningInDesktop } from "@/lib/window-controls";
import { forgetUndo } from "@/state/undo";
import { isOfflineToken } from "@note/protocol";
import type { AuthResult, User, UserProfileUpdate, UserSettings, UserSettingsUpdate } from "@note/protocol";
import { computed, readonly, ref, shallowRef } from "vue";

/**
 * Session state, as a module-scope singleton. There is exactly one session per tab, so making this a
 * store with instances would only add ceremony; the router guard, the shell and the WebSocket all
 * read the same three refs.
 */

export type AuthStatus = "unknown" | "authenticated" | "anonymous";

const status = ref<AuthStatus>("unknown");
const user = shallowRef<User | undefined>(undefined);

export const api = new ApiClient({
    /*
     * Every container operation over the socket, in a browser (ADR 0138).
     *
     * **Not in the desktop or Android app**, and the reason is not caution. There, a window's `/api`
     * request ends at this machine's `LocalOrigin`, on loopback — which answers it from the copy, or
     * queues a write in the outbox when there is no server (ADR 0042), or sends it to the server over
     * the app's own socket. The origin *is* the window's transport, and the network leg behind it is
     * the socket already. Routing the window's call over a second socket into the same process would be
     * a longer path to the same place, with its own copy of the offline path to grow.
     *
     * Decided once, here, rather than per call: the window is the desktop's for its whole life.
     * Imported lazily so `lib/connection` is not pulled into a test that only wants an API client, and
     * so this module does not close an import cycle with it.
     */
    ...(!runningInDesktop() && {
        socket: (op, call, signal) =>
            import("@/lib/connection").then(({ connection }) => connection.request(op, call, signal))
    }),
    onSessionLost() {
        // Something invalidated the session out from under us (revoked device, expired refresh
        // family). Drop straight to anonymous; the router sends the user to the login view.
        if (status.value !== "anonymous") {
            logger.info("session lost");
            status.value = "anonymous";
            user.value = undefined;
        }
    }
});

/*
 * A window looked at again — on a phone, the app brought back by a notification — refreshes a token
 * that expired while it was hidden before its first request needs it (`ApiClient.refreshIfDue`).
 */
if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") {
            void api.refreshIfDue();
        }
    });
}

export const authStatus = readonly(status);
export const currentUser = readonly(user);

/**
 * The signed-in user's platform preferences, or an empty set while signed out.
 *
 * They ride along on the user DTO rather than being fetched, so the first frame the shell draws
 * already knows which folder is the chat default and which icons this person has overridden.
 */
export const userSettings = computed<UserSettings>(() => user.value?.settings ?? {});

/**
 * Merges a patch into them. The server merges too — jsonb `||`, so two tabs changing two different
 * preferences do not overwrite each other — and answers with the whole user, which is what makes
 * this the single place the local copy is updated.
 */
export async function updateProfile(patch: UserProfileUpdate): Promise<void> {
    user.value = await api.updateProfile(patch);
}

/** Writes a partial settings patch and replaces the local user with the server's answer. Throws on failure. */
export async function updateUserSettings(patch: UserSettingsUpdate): Promise<void> {
    user.value = await api.updateUserSettings(patch);
}

let restoring: Promise<void> | undefined;

function adopt(result: AuthResult, report = true): void {
    api.setSession(result);
    user.value = result.user;
    status.value = "authenticated";
    if (report) {
        reportTimeZone();
    }
}

/**
 * Tells the server which time zone this device is in, when it differs from what it last heard.
 *
 * The assistant's prompt states the date and time in it (`agent/clock.ts`); the server has no other
 * way to know, and its own clock is UTC. Following the device rather than a setting is the point: a
 * laptop taken to another zone should be answered in that one, without anybody remembering to say.
 * Best effort — a failure here is a turn told the time in the previous zone, not an error worth a
 * toast — and skipped for the export page's render token, which cannot write settings.
 */
function reportTimeZone(): void {
    let zone: string | undefined;
    try {
        zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    } catch {
        return;
    }
    if (!zone || zone.length > 64 || user.value?.settings?.timeZone === zone) {
        return;
    }
    void api
        .updateUserSettings({ timeZone: zone })
        .then((updated) => {
            if (user.value?.id === updated.id) {
                user.value = updated;
            }
        })
        .catch((error: unknown) => logger.debug("could not report the time zone", error));
}

/**
 * Adopts a session the shell's own sign-in did not produce — the **render token** the export page is
 * loaded with (D13, ADR 0006), which is the one route in the application that authenticates without
 * anybody signing in.
 *
 * It exists because `api.setSession` is only half of adopting a session: it stores the token, and the
 * *user* lives in this module. `ExportView` called that half directly, so every plugin rendering into
 * an export saw `ctx.platform.user` as three empty strings — with no error anywhere, because an empty
 * display name is a legal display name. It surfaced as an exported appointment with no `ORGANIZER`
 * line, which is a missing property in a file nobody was looking at.
 *
 * Narrow on purpose: it takes the same `AuthResult` a login returns, so there is one way to be signed
 * in and this is not a second one.
 */
export function adoptSession(result: AuthResult): void {
    adopt(result, false);
}

/**
 * Called once before the first navigation. Attempts to trade the refresh cookie for a session; a
 * failure here is the ordinary signed-out case, not an error worth surfacing.
 */
export async function restoreSession(): Promise<void> {
    restoring ??= (async () => {
        /*
         * **The desktop app lets the window in on the session it remembers** (ADR 0002).
         *
         * Nothing renders until this resolves — the router awaits it before the first route — so on a
         * slow connection the window is blank for as long as one round trip takes, in front of an app
         * holding a copy of everything it was about to draw. Asked copy-first, the local origin
         * answers at once with the session it is already holding, and hands over a token it made up
         * to say so.
         *
         * What follows is **offline, exactly as the app already means it**: that token never leaves
         * the machine, so anything the copy cannot answer is the honest 503 rather than a request the
         * server would refuse. The real session is chased immediately, and replaces this one when it
         * arrives — or does not, and the app is simply offline, which is a state it knows how to be
         * in.
         *
         * A browser gets `undefined` from the first call and falls through to the second, which is
         * the only path this function had before.
         */
        const early = await fromThisMachine();
        if (early) {
            adopt(early.session, !early.local);
            bootMark("session", { from: early.local ? "this machine" : "server" });
            if (early.local) {
                void chaseTheRealSession();
            }
            return;
        }
        const answer = await refreshPatiently();
        const result = answer === "unreachable" ? undefined : answer;
        if (result) {
            adopt(result);
        } else {
            status.value = "anonymous";
        }
        bootMark("session", { from: result ? "server" : "none" });
    })();
    return restoring;
}

/**
 * The first refresh, asked of this machine before the server.
 *
 * `local` says which of the two answered. Only the desktop app's own origin mints a token with that
 * prefix, and only for a session it can vouch for; a server never answers this way. So `local` false
 * is an ordinary server-issued session — a browser, or an app too old to know the header — with
 * nothing to chase, and `undefined` is "ask the server properly", which is what happens next.
 */
async function fromThisMachine(): Promise<{ session: AuthResult; local: boolean } | undefined> {
    try {
        const answer = await api.refresh({ copyFirst: true });
        return answer ? { session: answer, local: isOfflineToken(answer.accessToken) } : undefined;
    } catch (error) {
        // The server is where the answer is, then, and `refreshPatiently` is about to ask it.
        logger.debug("this machine had no session to let the window in on", error);
        return undefined;
    }
}

/**
 * The real session, behind the one this machine let the window in on.
 *
 * Failing is not an error to show. Either the server refused the cookie — a genuine sign-out, and the
 * router puts up the sign-in page — or it could not be reached, in which case the local origin
 * answers with the remembered session again and the app stays exactly as it is: offline, and working.
 */
async function chaseTheRealSession(): Promise<void> {
    const result = await refreshPatiently();
    if (result === "unreachable") {
        // Not a refusal: the window keeps the session this machine let it in on, and the probe trades
        // it for a real one when the server answers (`state/probe.ts`). Going anonymous here signed a
        // phone out after thirty seconds of bad network (2026-11-27).
        logger.info("the server did not answer; staying on the session this machine remembered");
        return;
    }
    if (result) {
        adopt(result);
        return;
    }
    logger.info("the session this machine remembered was not one the server would renew");
    status.value = "anonymous";
    user.value = undefined;
}

/** How long a cold load keeps asking a server that does not answer before showing the sign-in page. */
const restorePatienceMs = 30_000;

/**
 * `api.refresh`, asked again while the failure is the network's rather than the server's answer.
 *
 * The page itself just loaded, so a refresh that cannot reach the server is almost always a blip —
 * and treating it as "signed out" sent a person with a perfectly good session to the sign-in page.
 * Bounded, because a server that is really down for longer should still end somewhere a person can
 * act; the sign-in page is that place, and signing in works once the server is back.
 *
 * Answers the session, `undefined` when the server refused the cookie, and `"unreachable"` when it gave
 * up without an answer — which only a cold load in a browser treats as signed out.
 */
async function refreshPatiently(): Promise<AuthResult | undefined | "unreachable"> {
    const giveUpAt = Date.now() + restorePatienceMs;
    for (let delay = 500; ; delay = Math.min(delay * 2, 5000)) {
        try {
            return await api.refresh();
        } catch (error) {
            if (Date.now() + delay > giveUpAt) {
                logger.warn("could not reach the server to restore the session", error);
                return "unreachable";
            }
            logger.debug("the session refresh did not get through; asking again", error);
            await new Promise((resolve) => setTimeout(resolve, delay));
        }
    }
}

/**
 * Signs in with a password. Throws an {@link ApiRequestError} with code `totp_required` when the account
 * has a second factor and no code was given — the login view asks for it and calls again.
 */
export async function login(email: string, password: string, totpCode?: string): Promise<void> {
    const result = await api.login(email, password, totpCode);
    adopt(result);
}

/**
 * Signs in with a passkey (ADR 0068). The credential is discoverable, so nothing was typed and there
 * is no address to pass — the authenticator is what said whose account this is.
 */
export function adoptPasskeySession(result: AuthResult): void {
    adopt(result);
}

/**
 * Replaces the local copy of the user after something changed it server-side — enrolling in TOTP,
 * removing it. The server answers those routes with the whole user for exactly this reason: two
 * shapes of the same account, one of them stale, is the bug that makes a settings panel lie.
 */
export function rememberUser(updated: User): void {
    user.value = updated;
}

/** Creates the account an invite names and signs straight into it. */
export async function redeemInvite(token: string, displayName: string, password: string): Promise<void> {
    const result = await api.redeemInvite(token, displayName, password);
    adopt(result);
}

/**
 * Signs out. Locally this always succeeds, even when the server cannot be reached, and it drops the undo
 * history with the session.
 */
export async function logout(): Promise<void> {
    try {
        await api.logout();
    } catch (error) {
        // The cookie is cleared server-side on a best-effort basis; locally we sign out regardless,
        // because refusing to log someone out because the network is down is indefensible.
        if (!(error instanceof ApiRequestError) || error.code !== "network") {
            logger.warn("logout failed", error);
        }
    }
    user.value = undefined;
    status.value = "anonymous";
    // Every entry in it is a call about somebody else's containers now.
    forgetUndo();
}
