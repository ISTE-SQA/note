import { sql } from "drizzle-orm";
import { createInterface } from "node:readline/promises";
import { loadConfig } from "../config.js";
import { createDatabase } from "../db/index.js";

/**
 * Empties an installation of its *content* while leaving its *accounts* alone.
 *
 * This exists because the end-to-end suite runs against the same database a person develops in, and
 * every run leaves a tree behind: a few hundred containers named after assertions, each with a CRDT
 * history and a search row. That is invisible in CI and unbearable in a sidebar. Rather than teach
 * every spec to tidy up after itself — which would make each of them responsible for state it did not
 * create, and would still leave the wreckage of a failed run — there is one command that resets the
 * whole thing.
 *
 * Real users, their identities and sessions, invitations and installed plugins survive: those are what
 * makes an instance *yours*, and re-seeding an admin and re-installing four plugin origins to get an
 * empty sidebar is a chore, not a reset. Everything a user made is gone, private roots included; they
 * are recreated on demand by `ContainerService.ensureUserRoot`.
 *
 * The accounts the suite invites are the exception: it creates one per run and they accumulate in the
 * admin list exactly the way their containers accumulate in the sidebar. They are recognised by the
 * address, not by a flag — `@example.test` is a reserved TLD nothing real can be reached at, and it is
 * the domain `e2e/helpers.ts` invites into.
 *
 * Blobs in object storage are *not* deleted — the platform is the only thing that may write there
 * (D1) and this is a database tool. They become unreferenced, which costs disk in development and
 * nothing else; `docker compose down -v` is the way to reclaim it.
 */
const tables = [
    // Ordered for readability only: one TRUNCATE with CASCADE takes them all at once, which is also
    // the only way to do it without arguing with foreign keys that point in both directions.
    "container",
    "container_reference",
    "crdt_snapshot",
    "crdt_update",
    "acl_grant",
    "blob",
    "blob_reference",
    "search_document",
    "export_job",
    "notification",
    "notification_mute",
    "view_group"
];

async function main(): Promise<void> {
    const config = loadConfig();
    if (config.NODE_ENV === "production") {
        throw new Error("Refusing to run against a production configuration.");
    }

    const confirmed = process.argv.includes("--yes") || (await ask(config.DATABASE_URL));
    if (!confirmed) {
        console.log("Nothing was deleted.");
        return;
    }

    const { db, close } = createDatabase({ ...config, DATABASE_POOL_MAX: 1 });
    try {
        const list = tables.map((table) => `"${table}"`).join(", ");
        await db.execute(sql.raw(`truncate table ${list} restart identity cascade`));
        // After the truncate, never before: `container.owner_id` refuses the delete while a container
        // of theirs still exists, which is the constraint doing its job.
        const removed = await db.execute(
            sql`delete from "user" where lower(email) like ${"%@example.test"} returning id`
        );
        console.log(`Emptied ${tables.length} tables and removed ${removed.length} test accounts.`);
        console.log("Real accounts, sessions and installed plugins were kept.");
    } finally {
        await close();
    }
}

async function ask(databaseUrl: string): Promise<boolean> {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
        const answer = await rl.question(`Delete all containers and their history in ${databaseUrl}? [y/N] `);
        return answer.trim().toLowerCase() === "y";
    } finally {
        rl.close();
    }
}

main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
});
