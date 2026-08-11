import { ApiClient, ApiRequestError } from "@/lib/api";
import { logger } from "@/lib/logger";
import type { AuthResult, User } from "@note/protocol";
import { readonly, ref, shallowRef } from "vue";

/**
 * Session state, as a module-scope singleton. There is exactly one session per tab, so making this a
 * store with instances would only add ceremony; the router guard, the shell and the WebSocket all
 * read the same three refs.
 */

export type AuthStatus = "unknown" | "authenticated" | "anonymous";

const status = ref<AuthStatus>("unknown");
const user = shallowRef<User | undefined>(undefined);

export const api = new ApiClient({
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

let restoring: Promise<void> | undefined;

function adopt(result: AuthResult): void {
    api.setSession(result);
    user.value = result.user;
    status.value = "authenticated";
}

/**
 * Called once before the first navigation. Attempts to trade the refresh cookie for a session; a
 * failure here is the ordinary signed-out case, not an error worth surfacing.
 */
export async function restoreSession(): Promise<void> {
    restoring ??= (async () => {
        const result = await api.refresh();
        if (result) {
            adopt(result);
        } else {
            status.value = "anonymous";
        }
    })();
    return restoring;
}

export async function login(email: string, password: string, totpCode?: string): Promise<void> {
    const result = await api.login(email, password, totpCode);
    adopt(result);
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
