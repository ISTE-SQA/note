import { describe, expect, it, vi } from "vitest";
import { assertAllowedHost, assertSameOrigin, isPrivateAddress, safePublicFetch } from "../src/outbound.js";

/**
 * The guard every plugin service's outbound request goes through.
 *
 * It exists because three of the four services in this repository did not have one: the mail service
 * fetched a mail's remote images from URLs the *browser* handed it, following redirects, with no
 * address check at all — an SSRF with a service inside the deployment's network as the deputy. The
 * literature service had the check and nothing shared it.
 */

describe("private address detection", () => {
    it("recognises the ranges an SSRF aims at", () => {
        for (const address of [
            "127.0.0.1",
            "10.1.2.3",
            "172.16.0.1",
            "172.31.255.255",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "0.0.0.0",
            "::1",
            "fd00::1",
            "fe80::1",
            // IPv4-mapped, which is how a v4 loopback gets past a check that only looks at v6 shapes.
            "::ffff:127.0.0.1"
        ]) {
            expect(isPrivateAddress(address), address).toBe(true);
        }
    });

    it("lets ordinary public addresses through", () => {
        for (const address of ["8.8.8.8", "1.1.1.1", "172.32.0.1", "192.169.0.1", "2606:4700::1111"]) {
            expect(isPrivateAddress(address), address).toBe(false);
        }
    });

    it("treats anything it cannot parse as private", () => {
        // Fail closed: an address this does not understand is not an address it will vouch for.
        expect(isPrivateAddress("not-an-address")).toBe(true);
        expect(isPrivateAddress("999.1.1.1")).toBe(true);
    });
});

describe("safePublicFetch", () => {
    it("refuses an address that resolves to a private range", async () => {
        const fetchImpl = vi.fn();
        await expect(safePublicFetch("http://127.0.0.1/latest/meta-data/", { fetchImpl })).rejects.toThrow(
            /private address/
        );
        // Refused before the socket, not after the answer.
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("refuses a scheme that is not http", async () => {
        const fetchImpl = vi.fn();
        await expect(safePublicFetch("file:///etc/passwd", { fetchImpl })).rejects.toThrow(/http and https/);
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    /**
     * The hop that makes `redirect: "follow"` useless as a guard: the first address passes, and the
     * *second* is the one the attacker wanted. Checking only the URL you were given checks the wrong
     * one.
     */
    it("re-checks every redirect hop", async () => {
        // Addresses rather than names throughout: the guard resolves a hostname, and a test that
        // needed DNS would be a test of the network. An IP literal takes the same path minus the
        // lookup.
        const fetchImpl = vi.fn(async (url: string) => {
            if (url === "https://93.184.216.34/pixel.gif") {
                return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } });
            }
            return new Response("should never be reached", { status: 200 });
        });

        await expect(
            safePublicFetch("https://93.184.216.34/pixel.gif", { fetchImpl: fetchImpl as unknown as typeof fetch })
        ).rejects.toThrow(/private address/);
        // The first hop was dialled; the second was refused before it could be.
        expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it("gives up rather than following a redirect loop forever", async () => {
        const fetchImpl = vi.fn(
            async () => new Response(null, { status: 302, headers: { location: "https://93.184.216.34/next" } })
        );
        await expect(
            safePublicFetch("https://93.184.216.34/start", {
                maxRedirects: 2,
                fetchImpl: fetchImpl as unknown as typeof fetch
            })
        ).rejects.toThrow(/redirects too many times/);
    });
});

describe("assertSameOrigin", () => {
    it("accepts a URL on the configured origin", () => {
        expect(assertSameOrigin("https://wiki.test/images/a.png", "https://wiki.test/w/api.php").hostname).toBe(
            "wiki.test"
        );
    });

    /**
     * The MediaWiki case: `file.url` comes out of the wiki's own API answer, and the request that
     * follows it carries the wiki's credentials. A wiki that names somewhere else is a wiki asking
     * this service to hand its authorisation header to a third party.
     */
    it("refuses a URL the configured host merely named", () => {
        expect(() => assertSameOrigin("http://169.254.169.254/latest/", "https://wiki.test/w/api.php")).toThrow(
            /is not https:\/\/wiki.test/
        );
    });

    it("counts a different port as a different origin", () => {
        expect(() => assertSameOrigin("https://wiki.test:9000/x", "https://wiki.test/w/api.php")).toThrow();
    });
});

describe("assertAllowedHost", () => {
    it("allows everything when the operator has listed nothing", () => {
        expect(assertAllowedHost("http://10.0.0.5/wiki", []).hostname).toBe("10.0.0.5");
    });

    it("matches a host exactly, and a leading dot as a suffix", () => {
        expect(assertAllowedHost("https://wiki.uni.test/x", ["wiki.uni.test"]).hostname).toBe("wiki.uni.test");
        expect(assertAllowedHost("https://a.uni.test/x", [".uni.test"]).hostname).toBe("a.uni.test");
        // The bare domain matches its own dotted pattern too, which is what an operator writing
        // `.uni.test` means by it.
        expect(assertAllowedHost("https://uni.test/x", [".uni.test"]).hostname).toBe("uni.test");
    });

    it("refuses a host outside the list", () => {
        expect(() => assertAllowedHost("http://169.254.169.254/", ["wiki.uni.test"])).toThrow(/not a host/);
        // And a suffix that only looks like one: `evil-uni.test` does not end in `.uni.test`.
        expect(() => assertAllowedHost("https://evil-uni.test/x", [".uni.test"])).toThrow(/not a host/);
    });
});
