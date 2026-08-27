import { sql } from "drizzle-orm";
import { loadConfig } from "../config.js";
import { AclService } from "../containers/acl.js";
import { DocumentProjection } from "../containers/projection.js";
import { ContainerTypeRegistry } from "../containers/registry.js";
import { ContainerService } from "../containers/service.js";
import { CrdtService } from "../crdt/service.js";
import { createDatabase } from "../db/index.js";
import { SecretStore } from "../containers/secrets.js";
import type { Logger } from "../logger.js";

/**
 * Re-derives what the platform reads out of a document, because **the rules changed and nothing else
 * would**.
 *
 * A document is projected when it *settles* — its title, its `container_reference` mirror, its
 * `document.section` rows and, since ADR 0084, its `document.code` rows. That is exactly right while
 * the rules are fixed and useless the day they are not: every document already written stays as the
 * old rules left it until somebody happens to type in it. When code blocks became containers, every
 * existing page had every one of its fences missing from the tree, and would have gone on missing
 * them for as long as nobody edited it.
 *
 * This is `reindex`'s sibling and works the other way round, deliberately. Indexing has a job and a
 * running worker, so that CLI enqueues and leaves. Projection has no job — it hangs off the CRDT
 * settle hook — so this one does the work itself, through `DocumentProjection.project`, which is the
 * same method the hook calls. Nothing about the derivation is reimplemented here; a CLI with its own
 * copy of the rules would be a second answer to drift apart from the first.
 *
 *     npm run -w @note/server reproject                 # every document the platform can read
 *     npm run -w @note/server reproject --dry-run       # say what would change, write nothing
 *
 * Safe to run twice: `project` is a reconcile, so a second pass over an already-correct document
 * matches every row and writes nothing.
 *
 * **It emits to nobody.** `ContainerService.emit` notifies listeners in *this* process, and the
 * listeners that push a change to open browsers live in the server's. So a sidebar that is open while
 * this runs shows the new rows on its next read of that level — expanding a node, or a reload.
 *
 * **Each document is forgotten as soon as it has been read.** `CrdtService` keeps what it loads, and
 * its eviction runs on a timer this process never starts — so a whole instance projected in one pass
 * would hold every document it had touched in memory at once. Six thousand of them is how a dev box
 * gets its dev stack killed by the OOM killer. Forgetting is safe here precisely because this reads
 * and never writes the CRDT: there is nothing unsnapshotted to lose.
 */

/** A console in the shape the services want; see `reindex.ts`, which explains the shim. */
const logger = {
    level: "info",
    silent: () => undefined,
    trace: () => undefined,
    debug: () => undefined,
    info: (...args: unknown[]) => console.log(...args.map(readable)),
    warn: (...args: unknown[]) => console.warn(...args.map(readable)),
    error: (...args: unknown[]) => console.error(...args.map(readable)),
    fatal: (...args: unknown[]) => console.error(...args.map(readable)),
    child: () => logger
} as unknown as Logger;

function readable(value: unknown): unknown {
    return typeof value === "object" && value !== null ? JSON.stringify(value) : value;
}

async function main(): Promise<void> {
    const dry = process.argv.includes("--dry-run");
    const types = process.argv.slice(2).filter((argument) => !argument.startsWith("-"));
    const config = loadConfig();
    const { db, close } = createDatabase(config);

    const crdt = new CrdtService(db, logger);
    const containerTypes = new ContainerTypeRegistry(db, logger);
    const acl = new AclService(db, containerTypes, logger);
    const containerService = new ContainerService(db, acl, containerTypes, logger, new SecretStore(db, config));
    const projection = new DocumentProjection(db, crdt, acl, containerService, containerTypes, logger);

    try {
        // Live containers only, and only the ones whose content the platform can read at all —
        // `project` returns immediately for anything else, and asking it about a drawing would spend
        // a CRDT load discovering that.
        const rows = await db.execute<{ id: string; type: string; title: string }>(
            types.length > 0
                ? sql`select id, type, title from container where deleted_at is null and type in ${types} order by updated_at desc`
                : sql`select id, type, title from container where deleted_at is null order by updated_at desc`
        );

        const markdown: { id: string; type: string; title: string }[] = [];
        for (const row of rows) {
            if (await projection.isMarkdown(row.type)) {
                markdown.push(row);
            }
        }

        if (markdown.length === 0) {
            logger.info("no documents to project");
            return;
        }
        if (dry) {
            const counts = new Map<string, number>();
            for (const row of markdown) {
                counts.set(row.type, (counts.get(row.type) ?? 0) + 1);
            }
            for (const [type, count] of [...counts].sort((left, right) => right[1] - left[1])) {
                logger.info(`  ${type}: ${count}`);
            }
            logger.info(`${markdown.length} documents would be projected`);
            return;
        }

        // What was missing, counted rather than asserted: the point of a backfill is the number at
        // the end, and "it ran" is not that number.
        const countRows = async (type: string): Promise<number> => {
            const [row] = await db.execute<{ n: string }>(
                sql`select count(*)::text as n from container where deleted_at is null and type = ${type}`
            );
            return Number(row?.n ?? 0);
        };
        const before = { code: await countRows("document.code"), section: await countRows("document.section") };

        let done = 0;
        let failed = 0;
        for (const row of markdown) {
            try {
                await projection.project(row.id);
                crdt.forget(row.id, "content");
                done += 1;
            } catch (error) {
                // One unreadable document must not stop the rest: a backfill that gives up halfway
                // leaves an instance in a state neither the old rules nor the new ones describe.
                failed += 1;
                logger.warn(`could not project ${row.title || row.id}: ${(error as Error).message}`);
            }
            if (done % 25 === 0 && done > 0) {
                logger.info(`  ${done}/${markdown.length}…`);
            }
        }
        const after = { code: await countRows("document.code"), section: await countRows("document.section") };
        logger.info(`projected ${done} documents${failed > 0 ? `, ${failed} failed` : ""}`);
        logger.info(`  code blocks: ${before.code} -> ${after.code}`);
        logger.info(`  sections:    ${before.section} -> ${after.section}`);
    } finally {
        await crdt.stop();
        await close();
    }
}

await main();
