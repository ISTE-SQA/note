import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * **A send request on a draft, sealed so that only the service that accepted it delivers it** (ADR 0025 §5).
 *
 * Mail and chat both hand sending to their service: a window prepares the message, asks once, and
 * the service records the request on the draft and carries it from there, retrying across restarts.
 * The draft's config is something the agent can write (`edit_container`), and the agent may draft but
 * never send (`Note.md` §8). A request that were only a field on the draft would therefore be a send
 * the agent could make. So the service seals what it accepted with an HMAC under its own token, which
 * nothing that writes drafts holds, and delivers only what carries a seal that verifies over exactly
 * that draft and exactly that request.
 */

/** JSON with every object's keys sorted, because the platform stores config as `jsonb`, which reorders them. */
export function canonical(value: unknown): string {
    if (Array.isArray(value)) {
        return `[${value.map(canonical).join(",")}]`;
    }
    if (value && typeof value === "object") {
        const entries = Object.entries(value as Record<string, unknown>)
            .filter(([, inner]) => inner !== undefined)
            .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
        return `{${entries.map(([name, inner]) => `${JSON.stringify(name)}:${canonical(inner)}`).join(",")}}`;
    }
    return JSON.stringify(value);
}

/** The seal over one request for one draft. */
export function sealRequest(key: string, draftId: string, request: unknown): string {
    return createHmac("sha256", key)
        .update(canonical([draftId, request]))
        .digest("hex");
}

/** Whether `seal` is this service's seal over exactly this draft and this request. */
export function sealHolds(key: string, draftId: string, request: unknown, seal: unknown): boolean {
    if (request === undefined || typeof seal !== "string") {
        return false;
    }
    const expected = Buffer.from(sealRequest(key, draftId, request), "hex");
    const presented = Buffer.from(seal, "hex");
    return presented.length === expected.length && timingSafeEqual(presented, expected);
}

/** How long after a failure that passes the next attempt comes: quick at first, then every quarter hour. */
export const courierRetryDelays = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000, 600_000, 900_000];

/** The wait before attempt `attempts + 1`, `attempts` counting the ones that already failed. */
export function courierRetryDelay(attempts: number): number {
    return courierRetryDelays[Math.min(Math.max(attempts, 1) - 1, courierRetryDelays.length - 1)]!;
}
