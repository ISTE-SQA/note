import { isIP } from "node:net";
import { lookup as lookupDns } from "node:dns/promises";

/**
 * The guard on every request a plugin service makes to somewhere that is not the platform.
 *
 * A plugin service sits **inside** the network the deployment runs in and takes instructions from
 * outside it — a URL somebody typed into a container's configuration, an address that arrived in a
 * mail, a link an API answered with. That is the textbook shape of a server-side request forgery, and
 * every service in this repository has the same two questions to answer about an outbound URL, so
 * they are answered here rather than four times over.
 *
 * The two questions are genuinely different, and conflating them is why this module exists:
 *
 *  - **"Is this address one we are willing to reach at all?"** — {@link assertPublicUrl}. For a URL
 *    that came out of *content*: a remote image in somebody's mail, a link in a bibliography entry.
 *    Nothing about content is trusted, so the answer is "public addresses only", enforced against the
 *    resolved address rather than the text, because `http://127.0.0.1.nip.io/` is not textually
 *    private and resolves straight to the loopback.
 *  - **"Is this the host we were configured to talk to?"** — {@link assertSameOrigin}. For a URL that
 *    came out of an *answer from that host*: the file path a MediaWiki API names for an upload. Those
 *    must not be held to "public only", because a deployment mirroring an internal wiki is the normal
 *    case and its address is private on purpose. What they must be held to is the origin the operator
 *    actually configured — otherwise a compromised or hostile wiki can name any URL it likes and have
 *    the service fetch it *with the wiki's credentials attached*, which is a credential leak wearing
 *    an SSRF's clothes.
 *
 * Neither closes DNS rebinding, and pretending otherwise would be worse than saying so: the name is
 * resolved here and resolved again by `fetch`, and a record with a one-second TTL can differ between
 * the two. Closing it needs a custom agent that dials the address this module already checked. It is
 * recorded in `docs/STATUS.md` rather than fixed, because the attack needs an authenticated account
 * *and* control of a nameserver, and the mitigation is a rewrite of every call site's transport.
 */

/** RFC 1918 and friends, plus IPv6's equivalents. Anything unparseable is treated as private. */
export function isPrivateAddress(address: string): boolean {
    if (isIP(address) === 6) {
        const value = address.toLowerCase();
        return (
            value === "::1" ||
            value === "::" ||
            value.startsWith("fc") ||
            value.startsWith("fd") ||
            value.startsWith("fe80") ||
            // IPv4-mapped: the v4 rules below are what actually govern these, and a mapped address is
            // the standard way of smuggling one past a v6-shaped check.
            value.startsWith("::ffff:")
        );
    }
    const parts = address.split(".").map(Number);
    if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
        return true;
    }
    const [a, b] = parts;
    return (
        a === 0 ||
        a === 10 ||
        a === 127 ||
        (a === 100 && b! >= 64 && b! <= 127) ||
        (a === 169 && b === 254) ||
        (a === 172 && b! >= 16 && b! <= 31) ||
        (a === 192 && b === 168) ||
        (a === 198 && (b === 18 || b === 19)) ||
        a! >= 224
    );
}

/**
 * Refuses anything that is not a public HTTP(S) address. For URLs that came out of content.
 *
 * The hostname is **resolved**, not pattern-matched, for the reason given above the module: a name is
 * not evidence of where it points.
 */
export async function assertPublicUrl(url: string): Promise<URL> {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        throw new Error("That is not a URL this can fetch");
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new Error("Only http and https addresses can be fetched");
    }
    const addresses = isIP(parsed.hostname)
        ? [{ address: parsed.hostname }]
        : await lookupDns(parsed.hostname, { all: true }).catch(() => {
              throw new Error(`${parsed.hostname} could not be resolved`);
          });
    if (addresses.length === 0) {
        throw new Error(`${parsed.hostname} could not be resolved`);
    }
    for (const { address } of addresses) {
        if (isPrivateAddress(address)) {
            throw new Error(`${parsed.hostname} resolves to a private address, which this will not fetch`);
        }
    }
    return parsed;
}

/**
 * Refuses a URL that is not on the same origin as `base`. For URLs that came out of the configured
 * host's own answers.
 *
 * Origin, not hostname: a wiki on `https://wiki.example` naming `http://wiki.example:9000/…` has
 * pointed the service at a different service on the same box, which is the same problem in a smaller
 * blast radius.
 */
export function assertSameOrigin(url: string, base: string): URL {
    let parsed: URL;
    let root: URL;
    try {
        parsed = new URL(url);
        root = new URL(base);
    } catch {
        throw new Error("That is not a URL this can fetch");
    }
    if (parsed.origin !== root.origin) {
        throw new Error(`${parsed.origin} is not ${root.origin}, which is the host this is configured for`);
    }
    return parsed;
}

export interface SafeFetchOptions extends RequestInit {
    /** Hops to follow by hand. Each one is re-checked; the default matches a browser's patience. */
    maxRedirects?: number;
    /** Injected by tests. Defaults to the global. */
    fetchImpl?: typeof fetch;
}

/**
 * `fetch` for a content-derived URL: public addresses only, and **every redirect hop re-checked**.
 *
 * Following redirects with `fetch`'s own `redirect: "follow"` would undo the check on the first hop —
 * a public host that answers `302 http://169.254.169.254/` is all it takes. So the hops are walked
 * here, and each one goes through {@link assertPublicUrl} before it is dialled.
 */
export async function safePublicFetch(url: string, options: SafeFetchOptions = {}): Promise<Response> {
    const { maxRedirects = 5, fetchImpl = fetch, ...init } = options;
    let current = url;
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
        await assertPublicUrl(current);
        const response = await fetchImpl(current, { ...init, redirect: "manual" });
        const location = response.headers.get("location");
        if (response.status >= 300 && response.status < 400 && location) {
            // Not followed by undici, so not read by it either: left alone, the body keeps its
            // socket until a collection happens to finalise it.
            await response.body?.cancel().catch(() => undefined);
            current = new URL(location, current).toString();
            continue;
        }
        return response;
    }
    throw new Error("That address redirects too many times");
}

/**
 * Refuses a host the operator has not listed. For the URL a *container's configuration* names.
 *
 * The mirror plugins take their host from a container somebody configured — a wiki's address, a chat
 * server's — and that is the feature, not a flaw: an instance mirroring an internal wiki is the normal
 * case, so {@link assertPublicUrl} is exactly the wrong guard there and would break it. What is left
 * over is that *any* approved account can point a mirror at any address and learn, from how the
 * service fails, whether something is listening there.
 *
 * So the operator gets to draw the line. An empty list allows every host, which is the default and
 * what a development checkout needs; a list of hostnames (a leading `.` meaning "and its subdomains")
 * narrows it to the servers an instance actually federates with.
 */
export function assertAllowedHost(url: string, allowed: readonly string[]): URL {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        throw new Error("That is not a URL this can fetch");
    }
    if (allowed.length === 0) {
        return parsed;
    }
    const host = parsed.hostname.toLowerCase();
    const permitted = allowed.some((entry) => {
        const pattern = entry.trim().toLowerCase();
        return pattern.startsWith(".") ? host === pattern.slice(1) || host.endsWith(pattern) : host === pattern;
    });
    if (!permitted) {
        throw new Error(`${parsed.hostname} is not a host this instance is allowed to reach`);
    }
    return parsed;
}
