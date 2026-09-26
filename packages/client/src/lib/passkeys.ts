import { api } from "@/state/auth";
import { runningInDesktop } from "@/lib/window-controls";
import { browserSupportsWebAuthn, startAuthentication, startRegistration } from "@simplewebauthn/browser";
import type { AuthResult, Passkey, PasskeySupport } from "@note/protocol";

/**
 * Signing in with a key pair instead of a password (ADR 0068).
 *
 * Two ends have to agree before a passkey button is worth drawing, and they can each say no for their
 * own reason. The **server** knows whether its public origin is one a credential can be bound to; the
 * **client** knows whether it is a thing that can hold one. This module is where the two answers are
 * combined, so that every caller asks once and gets a sentence it can show somebody.
 *
 * The client half is mostly about the desktop app. Electron ships Chromium's WebAuthn *plumbing* and
 * none of the browser UI or the platform bridge that drives it — `navigator.credentials.create` is
 * still unimplemented there (electron/electron#24573, open since 2020 and still being argued about in
 * August 2026), so there is nothing for a prompt to appear from. Even if that lands, the desktop app
 * serves its shell from loopback (ADR 0002), so its RP ID would be `127.0.0.1` and its credentials
 * would be a second, separate set that the browser could never see. Both halves are why the app says
 * so plainly instead of offering a button that fails.
 */

export interface PasskeyAvailability {
    available: boolean;
    /** Why not, in a sentence fit for a settings panel. Empty when available. */
    reason: string;
}

const desktopReason =
    "The desktop app cannot use passkeys: it serves the shell from your own machine, and Electron has " +
    "no WebAuthn support to offer a prompt from. Sign in here with your password, and use a passkey in " +
    "a browser.";

/** What this client can do, before the server is asked anything. */
export function clientPasskeySupport(): PasskeyAvailability {
    if (runningInDesktop()) {
        return { available: false, reason: desktopReason };
    }
    if (!browserSupportsWebAuthn()) {
        return { available: false, reason: "This browser does not support passkeys." };
    }
    return { available: true, reason: "" };
}

/**
 * Both halves. The client's answer wins when both are negative, because it is the more specific of
 * the two: "this app cannot" is more use to a reader than "this address cannot".
 */
export async function passkeyAvailability(): Promise<PasskeyAvailability> {
    const client = clientPasskeySupport();
    if (!client.available) {
        return client;
    }
    const server: PasskeySupport = await api.passkeySupport();
    return server.available ? { available: true, reason: "" } : { available: false, reason: server.reason };
}

/**
 * Registers a new credential: a challenge from the server, a prompt from the authenticator, and the
 * answer back. The label is a suggestion — the server defaults it when this is blank.
 *
 * The password buys the challenge. A passkey signs in on its own and outlives a password change, so
 * a live session is not enough on its own to add one (security audit 2026-09-07, M4).
 */
export async function enrolPasskey(label: string, password: string): Promise<Passkey> {
    const { challengeId, options } = await api.passkeyRegistrationChallenge(password);
    const response = await startRegistration({ optionsJSON: options as never });
    return api.registerPasskey(challengeId, response, label.trim() || undefined);
}

/**
 * Signs in with one. Nothing is typed first: the credential is discoverable, so the authenticator is
 * what says which account this is.
 */
export async function signInWithPasskey(): Promise<AuthResult> {
    const { challengeId, options } = await api.passkeyLoginChallenge();
    const response = await startAuthentication({ optionsJSON: options as never });
    return api.loginWithPasskey(challengeId, response);
}

/**
 * Turns whatever the authenticator threw into something worth showing.
 *
 * `NotAllowedError` is the one that matters: the spec uses it both for "the person pressed cancel"
 * and for "the timeout ran out", and its own message is empty. Reporting a blank error for a
 * deliberate cancellation is how a working flow gets reported as broken.
 */
export function passkeyErrorMessage(error: unknown): string | undefined {
    const name = (error as { name?: string })?.name;
    if (name === "NotAllowedError" || name === "AbortError") {
        return undefined;
    }
    if (name === "InvalidStateError") {
        return "That authenticator is already registered on this account.";
    }
    return error instanceof Error && error.message ? error.message : "That did not work.";
}

/** A first guess at what to call a new passkey, from whatever the browser will admit to. */
export function suggestedPasskeyLabel(): string {
    const platform = (navigator as { userAgentData?: { platform?: string } }).userAgentData?.platform;
    if (platform) {
        return `This ${platform} device`;
    }
    const agent = navigator.userAgent;
    for (const [needle, name] of [
        ["Windows", "Windows"],
        ["Mac", "Mac"],
        ["Android", "Android"],
        ["iPhone", "iPhone"],
        ["iPad", "iPad"],
        ["Linux", "Linux"]
    ] as const) {
        if (agent.includes(needle)) {
            return `This ${name} device`;
        }
    }
    return "This device";
}
