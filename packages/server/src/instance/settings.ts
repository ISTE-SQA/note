import { instanceSettings } from "../db/schema.js";
import type { Database } from "../db/index.js";
import type { InstanceSettings, InstanceSettingsUpdate } from "@note/protocol";
import { eq } from "drizzle-orm";

/** The row that is there before anybody has ever opened the settings dialog. See the table. */
const defaults: Omit<InstanceSettings, "updatedAt"> = {
    upstreamSearch: false
};

/**
 * What this instance has decided for everybody on it (ADR 0062).
 *
 * One row, read by the platform and never handed to a plugin: a plugin learns what it may do by
 * being called or not called. The service exists so that the *reading* of a policy is in one place —
 * a switch consulted in three files is a switch that is wrong in one of them.
 */
export class InstanceSettingsService {
    constructor(private readonly db: Database) {}

    /**
     * The settings, defaults included.
     *
     * **A missing row is the defaults, not an error.** The table is created by a migration and filled
     * by the first `update`, so every instance spends some of its life without a row in it — and the
     * answer there has to be the same as the answer for a row nobody has touched, or a fresh
     * deployment would behave differently from a configured one that was set back to the defaults.
     *
     * **Not cached.** It is a primary-key lookup of one row against a table with one row in it, and
     * the alternative is a switch that takes a while to take effect: an administrator turning
     * upstream search off has usually just decided that it should stop, and "within thirty seconds"
     * is not what they meant.
     */
    async read(): Promise<InstanceSettings> {
        const [row] = await this.db.select().from(instanceSettings).where(eq(instanceSettings.id, 1)).limit(1);
        if (!row) {
            return { ...defaults, updatedAt: null };
        }
        return { upstreamSearch: row.upstreamSearch, updatedAt: row.updatedAt.toISOString() };
    }

    /**
     * Changes what was named and leaves the rest, writing the row if this is the first time.
     *
     * `onConflictDoUpdate` rather than a read and a write: two administrators in two tabs are rare
     * and a lost row is not the kind of rare worth having.
     */
    async update(userId: string, patch: InstanceSettingsUpdate): Promise<InstanceSettings> {
        const changes = {
            ...(patch.upstreamSearch !== undefined && { upstreamSearch: patch.upstreamSearch }),
            updatedAt: new Date(),
            updatedBy: userId
        };
        await this.db
            .insert(instanceSettings)
            .values({ id: 1, ...defaults, ...changes })
            .onConflictDoUpdate({ target: instanceSettings.id, set: changes });
        return this.read();
    }
}
