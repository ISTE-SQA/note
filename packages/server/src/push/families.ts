import { and, eq, isNull, or, sql, type SQL } from "drizzle-orm";
import type { Database } from "../db/index.js";
import { pushDevices, sessions } from "../db/schema.js";

/**
 * A push registration ends with the session it was made on (ADR 0211, security review 2026-12-14 M8).
 *
 * `AuthService` calls these wherever it revokes a session family, so that a phone signed out, revoked
 * from Settings, outlived by a password change or belonging to a disabled account stops being sent
 * notifications at once rather than for as long as its row happens to last. `PushService.deliver`
 * asks {@link liveFamily} as well, which covers what ends a family without passing through here: an
 * expiry, and the command-line password reset.
 *
 * A row with no family predates migration 0017; which session registered it is unknown, so it goes
 * whenever any family of its account does. Its phone registers again at its next start if it is still
 * signed in, and that registration carries the family.
 */

/** Deletes the devices registered on one family, and its account's devices that name no family. */
export async function forgetFamilyDevices(db: Database, userId: string, familyId: string): Promise<number> {
    return forget(
        db,
        and(eq(pushDevices.userId, userId), or(eq(pushDevices.familyId, familyId), isNull(pushDevices.familyId)))!
    );
}

/** Deletes every device of the account except those registered on `keepFamilyId`. */
export async function forgetOtherFamilyDevices(db: Database, userId: string, keepFamilyId: string): Promise<number> {
    return forget(
        db,
        and(eq(pushDevices.userId, userId), sql`${pushDevices.familyId} is distinct from ${keepFamilyId}`)!
    );
}

/** Deletes every device of the account: all its sessions are gone, or it is disabled. */
export async function forgetUserDevices(db: Database, userId: string): Promise<number> {
    return forget(db, eq(pushDevices.userId, userId));
}

/**
 * True for a device that may be pushed to: its family still has a link neither revoked nor expired,
 * or it names no family yet (see the module comment). A refresh inserts the family's next link before
 * it revokes the one presented, so a healthy family is never seen without one.
 */
export function liveFamily(): SQL<boolean> {
    return sql<boolean>`(${pushDevices.familyId} is null or exists (
        select 1 from ${sessions}
        where ${sessions.familyId} = ${pushDevices.familyId}
          and ${sessions.revokedAt} is null
          and ${sessions.expiresAt} > now()
    ))`;
}

async function forget(db: Database, where: SQL): Promise<number> {
    const deleted = await db.delete(pushDevices).where(where).returning({ id: pushDevices.id });
    return deleted.length;
}
