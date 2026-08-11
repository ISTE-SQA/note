import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import type { Config } from "../config.js";
import * as schema from "./schema.js";

export * as schema from "./schema.js";

export type Database = ReturnType<typeof createDatabase>["db"];

/**
 * One pool per process. `onnotice` is silenced because postgres.js otherwise prints every
 * `NOTICE: relation already exists` from migrations straight to stderr, bypassing pino.
 */
export function createDatabase(config: Config) {
    const client = postgres(config.DATABASE_URL, {
        max: config.DATABASE_POOL_MAX,
        onnotice: () => {},
        // Statement-level safety net. Long analytical work (search, compaction) runs on its own
        // connection with an explicit override rather than raising this.
        connect_timeout: 10
    });

    const db = drizzle(client, { schema });

    return {
        db,
        client,
        async close(): Promise<void> {
            await client.end({ timeout: 5 });
        }
    };
}
