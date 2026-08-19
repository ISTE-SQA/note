import { logger } from "@/lib/logger";
import { ref, type Ref } from "vue";

/**
 * The VPN, where the server is inside a university network (ADR 0048).
 *
 * Desktop-only, like the offline setting and for the same reason: it is about how *this machine*
 * reaches the network, which a browser has nothing to say about. The main process owns it — it runs
 * the tunnel and holds the password — so this is a reactive mirror of what it reports rather than a
 * second copy of anything.
 *
 * The password goes one way. It can be set and it can be forgotten; it is never read back, because
 * the page it would be read into is the page plugin code runs in.
 */

export type VpnMode = "off" | "auto" | "always";

export interface VpnState {
    mode: VpnMode;
    gateway: string;
    group: string;
    username: string;
    /** Whether a password is held. */
    credentialled: boolean;
    /** Whether this machine can hold one at all — a Linux session with no keyring cannot. */
    keyring: boolean;
    state: "off" | "connecting" | "up" | "failed";
    /** The address the university gave this machine on the tunnel, while it is up. */
    address?: string;
    reason?: string;
    since?: string;
    /** Set when the change that was just asked for could not be saved. */
    error?: string;
}

export interface VpnChange {
    mode?: VpnMode;
    gateway?: string;
    group?: string;
    username?: string;
    /** A new password, `null` to forget the one that is held, or absent to leave it alone. */
    password?: string | null;
}

interface Bridge {
    desktop?: boolean;
    vpn?: (settings?: VpnChange) => Promise<VpnState | undefined>;
    onVpnChanged?: (listener: () => void) => () => void;
}

const bridge = (): Bridge | undefined => (globalThis as { note?: Bridge }).note;

/** Whether this shell can have a VPN at all. */
export function vpnSupported(): boolean {
    return bridge()?.desktop === true && typeof bridge()?.vpn === "function";
}

export const vpnState: Ref<VpnState | undefined> = ref(undefined);
export const vpnBusy: Ref<boolean> = ref(false);

export async function loadVpn(): Promise<void> {
    if (vpnSupported()) {
        await apply(undefined);
    }
}

export async function setVpn(change: VpnChange): Promise<string | undefined> {
    if (!vpnSupported()) {
        return "This is only a setting in the desktop app.";
    }
    return apply(change);
}

/** Follows the tunnel while a view is showing it; returns the unsubscribe. */
export function watchVpn(): () => void {
    void loadVpn();
    return bridge()?.onVpnChanged?.(() => void loadVpn()) ?? (() => {});
}

async function apply(change: VpnChange | undefined): Promise<string | undefined> {
    vpnBusy.value = true;
    try {
        const answer = await bridge()!.vpn!(change);
        vpnState.value = answer;
        return answer?.error;
    } catch (error) {
        logger.warn("the VPN setting could not be read", error);
        return "The desktop app did not answer.";
    } finally {
        vpnBusy.value = false;
    }
}

/** What the tunnel is doing, in words rather than in a state name. */
export function describeVpn(state: VpnState | undefined): string {
    if (!state) {
        return "";
    }
    switch (state.state) {
        case "up":
            return state.address ? `Connected as ${state.address}` : "Connected";
        case "connecting":
            return "Connecting…";
        case "failed":
            return state.reason ?? "Not connected";
        default:
            return state.mode === "off" ? "Off" : "Not connected";
    }
}
