import { ApiClient, ApiRequestError } from "@/lib/api";
import { logger } from "@/lib/logger";
import { runningInDesktop } from "@/lib/window-controls";
import type { AuthResult, User, UserSettings, UserSettingsUpdate } from "@note/protocol";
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
     * Writes over the socket, in a browser (ADR 0138).
     *
     * **Not in the desktop app**, and the reason is not caution. There, a window's `/api` request
     * already ends at this machine's `LocalOrigin` — which is what applies a write to the copy and
     * queues it in the outbox when there is no server (ADR 0043, 0046). Routing the same write over
     * a socket that ends in the same process, to be handed back to that origin, is a longer path to
     * the same place, and one that would have to grow its own copy of the offline write path to get
     * there. The origin *is* the desktop's local write transport; the socket is for the case where a
     * write really does cross a network.
     *
     * Imported lazily so `lib/connection` is not pulled into the export view or any test that only
     * wants an API client, and so this module does not close an import cycle with it.
     */
    socket: (op, containerId, body, signal) => {
        if (runningInDesktop()) {
            // Falls through to `fetch`, which in that app is this machine's own origin.
            return Promise.reject(new Error("the desktop writes through its local origin"));
        }
        return import("@/lib/connection").then(({ connection }) => connection.request(op, containerId, body, signal));
    },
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
export async function updateUserSettings(patch: UserSettingsUpdate): Promise<void> {
    user.value = await api.updateUserSettings(patch);
}

let restoring: Promise<void> | undefined;

function adopt(result: AuthResult): void {
    api.setSession(result);
    user.value = result.user;
    status.value = "authenticated";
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
    adopt(result);
}

/**
 * Called once before the first navigation. Attempts to trade the refresh cookie for a session; a
 * failure here is the ordinary signed-out case, not an error worth surfacing.
 */
export async function restoreSession(): Promise<void> {
    restoring ??= (async () => {
        const result = await refreshPatiently();
        if (result) {
            adopt(result);
        } else {
            status.value = "anonymous";
        }
    })();
    return restoring;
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
 */
async function refreshPatiently(): Promise<AuthResult | undefined> {
    const giveUpAt = Date.now() + restorePatienceMs;
    for (let delay = 500; ; delay = Math.min(delay * 2, 5000)) {
        try {
            return await api.refresh();
        } catch (error) {
            if (Date.now() + delay > giveUpAt) {
                logger.warn("could not reach the server to restore the session", error);
                return undefined;
            }
            logger.debug("the session refresh did not get through; asking again", error);
            await new Promise((resolve) => setTimeout(resolve, delay));
        }
    }
}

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

export async function redeemInvite(token: string, displayName: string, password: string): Promise<void> {
    const result = await api.redeemInvite(token, displayName, password);
    adopt(result);
}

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
}
