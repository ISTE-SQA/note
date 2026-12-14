import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import type { Config } from "../config.js";
import * as schema from "./schema.js";

export * as schema from "./schema.js";

export type Database = ReturnType<typeof createDatabase>["db"];

/**
 * The handle inside `db.transaction(...)`. It has the same query surface as {@link Database} but not
 * its connection-management methods, so helpers that must work in both take this union.
 */
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
export type Queryable = Database | Transaction;

/**
 * One pool per process. `onnotice` is silenced because postgres.js otherwise prints every
 * `NOTICE: relation already exists` from migrations straight to stderr, bypassing pino.
 */
export function createDatabase(config: Config) {
    const client = postgres(config.DATABASE_URL, {
        max: config.DATABASE_POOL_MAX,
        onnotice: () => {},
        // Seconds to wait for a connection to open, so an unreachable database fails a request
        // rather than hanging it.
        connect_timeout: 10,
        connection: {
            // A transaction left open by a leak holds the change feed's ceiling back for as long as it
            // lasts (`ChangeFeed.horizon`, ADR 0135), and every reader's catch-up with it. Nothing the
            // server does waits this long inside a transaction, so past ten minutes idle it is a leak,
            // and Postgres ends the session; postgres.js opens a new one.
            idle_in_transaction_session_timeout: 600_000,
            // A statement that has stopped ending — a walk round a cycle in `parent_id` — is cancelled
            // rather than left holding its connection until the pool is gone for everybody
            // (`DATABASE_STATEMENT_TIMEOUT_MS`; 0 is Postgres's own "no limit").
            statement_timeout: config.DATABASE_STATEMENT_TIMEOUT_MS
        }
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
