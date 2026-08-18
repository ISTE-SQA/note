import { isIP } from "node:net";

/**
 * "Is this caller inside one of these networks?" — the check behind `RENDER_SERVICE_ALLOWED_IPS`.
 *
 * It exists because the render service's internal callbacks sit on the same listener as everything
 * else and are guarded by one static shared secret (ADR 0006). The secret is the credential; this is
 * the blast radius. A leaked `RENDER_SERVICE_TOKEN` should still not be usable from outside the
 * network the renderer actually runs in, and an operator should not have to trust that the reverse
 * proxy's deny rule survives every future edit to it.
 *
 * Written out rather than taken as a dependency: it is thirty lines, and the alternative is a package
 * in the trust path of the one route that hands back a token for somebody's container.
 *
 * Addresses are compared as integers, so `10.0.0.0/8` and `2001:db8::/32` are the same operation at
 * different widths. IPv4-mapped IPv6 (`::ffff:10.0.0.1`, which is what a dual-stack listener reports
 * for an IPv4 peer) is folded to its IPv4 form first, so a rule written the obvious way matches the
 * address the socket actually reports.
 */

/** `::ffff:10.0.0.1` and `::ffff:a00:1` both mean 10.0.0.1. Only the dotted form is folded here. */
function unmap(address: string): string {
    const match = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
    return match ? match[1]! : address;
}

/** An address as a big-endian integer, with its bit width, or undefined if it is not an address. */
function toNumber(address: string): { value: bigint; bits: number } | undefined {
    const family = isIP(address);
    if (family === 4) {
        const parts = address.split(".").map(Number);
        if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
            return undefined;
        }
        return { value: parts.reduce((total, part) => (total << 8n) | BigInt(part), 0n), bits: 32 };
    }
    if (family !== 6) {
        return undefined;
    }
    // `isIP` has already established the shape, so expansion only has to handle the `::` elision and
    // a trailing dotted-quad.
    let text = address;
    const dotted = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
    if (dotted) {
        const parts = dotted[1]!.split(".").map(Number);
        const high = ((parts[0]! << 8) | parts[1]!).toString(16);
        const low = ((parts[2]! << 8) | parts[3]!).toString(16);
        text = `${text.slice(0, dotted.index)}${high}:${low}`;
    }
    const [head = "", tail = ""] = text.split("::", 2);
    const left = head ? head.split(":") : [];
    const right = text.includes("::") ? (tail ? tail.split(":") : []) : [];
    const missing = 8 - left.length - right.length;
    if (missing < 0) {
        return undefined;
    }
    const groups = text.includes("::") ? [...left, ...Array<string>(missing).fill("0"), ...right] : left;
    if (groups.length !== 8) {
        return undefined;
    }
    let value = 0n;
    for (const group of groups) {
        value = (value << 16n) | BigInt(Number.parseInt(group || "0", 16));
    }
    return { value, bits: 128 };
}

/**
 * Whether `address` falls inside `entry`, which is either a bare address or a CIDR block.
 *
 * A malformed entry matches nothing rather than everything — a typo in an operator's allowlist must
 * fail closed, and the boot log will say the route is refusing callers.
 */
export function addressMatches(address: string, entry: string): boolean {
    const [network = "", prefix] = entry.split("/", 2);
    const left = toNumber(unmap(address.trim()));
    const right = toNumber(unmap(network.trim()));
    if (!left || !right || left.bits !== right.bits) {
        return false;
    }
    const length = prefix === undefined ? left.bits : Number(prefix);
    if (!Number.isInteger(length) || length < 0 || length > left.bits) {
        return false;
    }
    const mask = length === 0 ? 0n : (~0n << BigInt(left.bits - length)) & ((1n << BigInt(left.bits)) - 1n);
    return (left.value & mask) === (right.value & mask);
}

/** An empty allowlist permits every address — the development and end-to-end case. */
export function addressAllowed(address: string, allowed: readonly string[]): boolean {
    return allowed.length === 0 || allowed.some((entry) => addressMatches(address, entry));
}
