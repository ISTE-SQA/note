import { and, eq, lt } from "drizzle-orm";
import type { Database } from "../db/index.js";
import { idempotencyRecords } from "../db/schema.js";
import type { Logger } from "../logger.js";

/**
 * `Idempotency-Key`, finally honoured (ADR 0042; PLAN open work item 6).
 *
 * The header has been in the SDK's vocabulary since Milestone 4 and the platform ignored it, which is
 * why `plugin-sdk-server` says in a comment that it cannot retry a `POST` on a 5xx. The desktop app's
 * outbox is what makes that matter: it holds a send that could not go out and tries again whenever
 * there is a network, and the case it has to survive is the one where the *answer* was lost rather
 * than the request — the mail went, the reply did not come back, and the retry would send it twice.
 *
 * Deliberately narrow. It covers the one route where a repeat is a message on somebody else's server,
 * and it is a **memo of the answer**, not a lock: two calls with one key genuinely at the same time
 * would both go through. That cannot happen from an outbox, which is serial and lives on one machine,
 * and building a lock for a case that does not arise would be a distributed-systems problem taken on
 * for nothing.
 */

/** How long an answer is worth keeping. A retry a week late is a decision, not a network healing. */
const keepMs = 7 * 24 * 60 * 60 * 1000;

/** Remembers the answer given for an `Idempotency-Key`, so a retry gets it again rather than a second effect. */
export class IdempotencyStore {
    constructor(
        private readonly db: Database,
        private readonly log: Logger
    ) {}

    /** What was answered for this key before, or nothing if it is new. */
    async recall(userId: string, key: string, route: string): Promise<unknown | undefined> {
        const [row] = await this.db
            .select({ route: idempotencyRecords.route, response: idempotencyRecords.response })
            .from(idempotencyRecords)
            .where(and(eq(idempotencyRecords.userId, userId), eq(idempotencyRecords.key, key)))
            .limit(1);
        if (!row) {
            return undefined;
        }
        if (row.route !== route) {
            // The same key for a different request. Not answered from here — the caller has made a
            // mistake, and inventing an answer for it would hide the mistake rather than the retry.
            this.log.warn({ userId, key, route }, "an idempotency key was reused for another route");
            return undefined;
        }
        return row.response;
    }

    /** Remembers what was answered, and sweeps what has aged out. */
    async record(userId: string, key: string, route: string, response: unknown): Promise<void> {
        await this.db
            .insert(idempotencyRecords)
            .values({ userId, key, route, response: response ?? null })
            .onConflictDoNothing();
        // Cheap and rare: this runs once per *queued* send, of which there are a handful a day even
        // on a busy machine, so it needs no timer and no job of its own.
        await this.db.delete(idempotencyRecords).where(lt(idempotencyRecords.createdAt, new Date(Date.now() - keepMs)));
    }

    /** The header, validated. Anything unreasonable is treated as absent rather than as an error. */
    static keyOf(headers: Record<string, unknown>): string | undefined {
        const raw = headers["idempotency-key"];
        const value = Array.isArray(raw) ? raw[0] : raw;
        return typeof value === "string" && value.length >= 8 && value.length <= 200 ? value : undefined;
    }
}
