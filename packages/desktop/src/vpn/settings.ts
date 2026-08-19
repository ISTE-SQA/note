/**
 * What the VPN is configured to do, and what it is doing (ADR 0048).
 *
 * Its own file so that the session store and the tunnel can both have it without importing each
 * other: the session holds these, and the tunnel acts on them.
 */

export type VpnMode = "off" | "auto" | "always";

export interface VpnSettings {
    mode: VpnMode;
    gateway: string;
    group: string;
    username: string;
}

export interface VpnState extends VpnSettings {
    /** Whether a password is held. Never the password itself, which does not leave this process. */
    credentialled: boolean;
    /** Whether this machine can hold one at all — a Linux session with no keyring cannot. */
    keyring: boolean;
    state: "off" | "connecting" | "up" | "failed";
    address?: string;
    reason?: string;
    since?: string;
}

/**
 * The university's own gateway, as the default nobody should have to look up.
 *
 * `vpn2` rather than `vpn`: it is the one behind the stateful firewall, and it is what people are
 * told to use. It is also a load balancer in front of ocserv rather than a single Cisco ASA, which
 * the tunnel handles — see ADR 0048. Either address works here.
 */
export const defaultGateway = "vpn2.example.org";

export const emptyVpnSettings: VpnSettings = {
    mode: "off",
    gateway: defaultGateway,
    group: "",
    username: ""
};
