import { describe, expect, it } from "vitest";
import { addressAllowed, addressMatches } from "../src/http/ip-allowlist.js";

/**
 * `RENDER_SERVICE_ALLOWED_IPS`. The render service's callbacks live on the public listener behind one
 * static shared secret, and one of them hands back a token scoped to somebody's container — so an
 * operator who knows which network the renderer runs in should be able to say so, and a leaked secret
 * is then not sufficient on its own.
 */

describe("addressMatches", () => {
    it("matches a bare address exactly", () => {
        expect(addressMatches("10.0.0.5", "10.0.0.5")).toBe(true);
        expect(addressMatches("10.0.0.6", "10.0.0.5")).toBe(false);
    });

    it("matches inside a v4 CIDR block and outside it", () => {
        expect(addressMatches("10.4.1.7", "10.0.0.0/8")).toBe(true);
        expect(addressMatches("11.0.0.1", "10.0.0.0/8")).toBe(false);
        expect(addressMatches("192.168.4.9", "192.168.4.0/24")).toBe(true);
        expect(addressMatches("192.168.5.9", "192.168.4.0/24")).toBe(false);
    });

    it("matches v6, including a block", () => {
        expect(addressMatches("::1", "::1")).toBe(true);
        expect(addressMatches("2001:db8::5", "2001:db8::/32")).toBe(true);
        expect(addressMatches("2001:db9::5", "2001:db8::/32")).toBe(false);
    });

    /**
     * A dual-stack listener reports an IPv4 peer as `::ffff:10.0.0.5`. An operator writes `10.0.0.0/8`,
     * because that is the network they have — so the address is folded before it is compared, rather
     * than the operator being expected to know which form the socket will hand over.
     */
    it("folds an IPv4-mapped v6 address to its v4 form", () => {
        expect(addressMatches("::ffff:10.0.0.5", "10.0.0.0/8")).toBe(true);
        expect(addressMatches("::ffff:11.0.0.5", "10.0.0.0/8")).toBe(false);
    });

    it("never matches across families", () => {
        expect(addressMatches("10.0.0.5", "2001:db8::/32")).toBe(false);
        expect(addressMatches("2001:db8::5", "10.0.0.0/8")).toBe(false);
    });

    it("treats a malformed entry as matching nothing", () => {
        // Fail closed. A typo in an operator's allowlist must refuse callers, never admit them.
        expect(addressMatches("10.0.0.5", "10.0.0.0/nonsense")).toBe(false);
        expect(addressMatches("10.0.0.5", "10.0.0.0/33")).toBe(false);
        expect(addressMatches("10.0.0.5", "not-an-address")).toBe(false);
    });
});

describe("addressAllowed", () => {
    it("permits everything when nothing is listed", () => {
        // The development and end-to-end case: no list, no restriction.
        expect(addressAllowed("203.0.113.9", [])).toBe(true);
    });

    it("permits an address in any one of the entries", () => {
        expect(addressAllowed("10.0.0.5", ["192.168.0.0/16", "10.0.0.0/8"])).toBe(true);
        expect(addressAllowed("172.20.0.1", ["192.168.0.0/16", "10.0.0.0/8"])).toBe(false);
    });
});
