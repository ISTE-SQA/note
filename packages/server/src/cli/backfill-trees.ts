import { isNull, sql } from "drizzle-orm";
import pino from "pino";
import { loadConfig } from "../config.js";
import { AclService } from "../containers/acl.js";
import { TreeService } from "../containers/tree.js";
import { CrdtService } from "../crdt/service.js";
import { createDatabase } from "../db/index.js";
import { containers } from "../db/schema.js";

/**
 * Builds a tree document for every ACL root in the installation, from the columns (ADR 0040).
 *
 * ## Why this is a job and not a boot step
 *
 * Until ADR 0040 the containment tree lived only in `container.parent_id` and `container.sort_key`.
 * Those columns are still there and are still what the sidebar reads, but the authority is now a Loro
 * movable tree, and an installation that predates the change has none. A server that built them
 * lazily, on first write, would have two instances racing to create the same document's root node —
 * and Loro would merge the race into a tree with two roots, which is not a tree.
 *
 * So it happens exactly once per revision, here, before the servers take traffic. It is the same
 * shape as `plugins:sync`: a bootstrap Job in the deployment, keyed on the revision.
 *
 * ## What it does, and what it is safe to do twice
 *
 * For every root container, and every container that broke ACL inheritance — the two things that make
 * an ACL root — it walks the region that root governs and places each container in the document under
 * the parent the columns say it has, in the order the columns say. Then it writes the sort keys back,
 * because Loro's fractional indices are not the ones `fractional-indexing` produced: the *order* is
 * preserved, the keys themselves are not.
 *
 * Running it again is a no-op on anything already correct, and a repair on anything that has drifted.
 * It never deletes a container and never changes a parent the columns did not already have.
 */

const log = pino({ level: process.env.LOG_LEVEL ?? "info" });

async function main(): Promise<void> {
    const config = loadConfig();
    const { db, close } = createDatabase(config);
    const crdt = new CrdtService(db, log);
    const acl = new AclService(db);
    const tree = new TreeService({
        db,
        crdt,
        acl,
        log,
        // Nothing is listening: this process has no sockets and no bus. A running server picks the
        // documents up from the update log the moment anything subscribes.
        publish: () => {}
    });

    // Every root, plus every container that broke inheritance. Together these are exactly the ACL
    // roots, which is exactly the set of tree documents.
    const roots = await db.select({ id: containers.id }).from(containers).where(isNull(containers.parentId));
    const broken = await db.execute<{ id: string }>(sql`
        select id from ${containers} where inherit_acl = false and parent_id is not null
    `);
    const documents = [...roots.map((row) => row.id), ...broken.map((row) => row.id)];

    let failed = 0;
    for (const docId of documents) {
        try {
            await tree.rebuild(docId);
            log.info({ docId }, "built a tree document");
        } catch (error) {
            failed += 1;
            log.error({ err: error, docId }, "could not build a tree document");
        }
    }

    await crdt.stop();
    await close();
    log.info({ documents: documents.length, failed }, "tree backfill finished");
    if (failed > 0) {
        process.exitCode = 1;
    }
}

await main();
