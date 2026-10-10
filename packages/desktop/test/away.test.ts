import { describe, expect, it } from "vitest";
import { awayHolds, type AwayState } from "../src/away.js";

/**
 * The socket and the VPN while the Android app is off the screen (ADR 0211).
 *
 * The download cases are the reason this is a rule of its own: a file saved from the app is read
 * through the origin, and for a server behind the VPN the origin's read goes through the tunnel — so
 * the tunnel going down five minutes after the app left the screen, or at once on mobile data, left a
 * half-written file in Downloads (reported 2026-10-10).
 */
const front: AwayState = { away: false, allowed: true, passing: false, downloading: false, idleDue: true };
const away: AwayState = { ...front, away: true };

describe("awayHolds", () => {
    it("holds nothing while the app is in front", () => {
        expect(awayHolds(front)).toEqual({ socket: false, vpn: undefined });
    });

    it("puts the socket down at once and the VPN after its five minutes", () => {
        expect(awayHolds({ ...away, idleDue: false })).toEqual({ socket: true, vpn: undefined });
        expect(awayHolds(away)).toEqual({ socket: true, vpn: "idle" });
    });

    it("puts both down at once on a metered connection the person has not allowed", () => {
        expect(awayHolds({ ...away, allowed: false, idleDue: false })).toEqual({ socket: true, vpn: "metered" });
    });

    it("lets a pass have both", () => {
        expect(awayHolds({ ...away, passing: true })).toEqual({ socket: false, vpn: undefined });
    });

    it("keeps the VPN for a download after the five minutes, and leaves the socket down", () => {
        expect(awayHolds({ ...away, downloading: true })).toEqual({ socket: true, vpn: undefined });
    });

    it("keeps the VPN for a download on a metered connection, which the person asked for", () => {
        expect(awayHolds({ ...away, allowed: false, downloading: true })).toEqual({ socket: true, vpn: undefined });
    });

    it("idles the VPN once the download is done and the five minutes are up", () => {
        expect(awayHolds({ ...away, downloading: false })).toEqual({ socket: true, vpn: "idle" });
    });
});
