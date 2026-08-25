import { sql } from "drizzle-orm";
import { loadConfig } from "../config.js";
import { createDatabase } from "../db/index.js";
import { BullJobs } from "../jobs/queue.js";
import type { Logger } from "../logger.js";

/**
 * Re-indexes containers, because **the rules changed and nothing else would**.
 *
 * The index repairs itself in one direction only. `search_document.updated_at` is written as the
 * container's own, so the sweep can spot a row that is older than the thing it describes — a rename
 * it missed, a container that predates the index, a row lost to a crash. What it cannot spot is a row
 * that is a perfectly current answer to a question the platform has since stopped asking.
 *
 * That is what happened to `textSummarisesChildren` (2026-08-25). Chat rooms indexed before the rule
 * existed kept a body that was their whole transcript, so `test` went on returning three channels
 * alongside the messages in them, snippets and all, on an instance whose code had been fixed. New
 * rooms were clean and old ones were not, which is the worst of both and impossible to see from the
 * code.
 *
 * So: enqueue the ordinary `index` job for each container, and let the running server do the work
 * through the same path a rename takes. Nothing is written here — a CLI that reimplemented indexing
 * would be a second answer to drift apart from the first.
 *
 *     npm run -w @note/server reindex                    # everything
 *     npm run -w @note/server reindex rocketchat-channel mail-thread
 *
 * Safe to run at any time and safe to run twice: `index` is keyed by container id, so a second run
 * while the first is still going replaces the queued job rather than doubling it.
 */
/**
 * A console, in the shape `BullJobs` wants.
 *
 * The server's logger is Fastify's and there is no Fastify here. This is a CLI: what it has to say is
 * meant for the person who ran it, and pino's JSON would be worse at that than a line of text.
 */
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

/** pino takes `(object, message)` as often as `(message)`; both have to read as a line here. */
function readable(value: unknown): unknown {
    return typeof value === "object" && value !== null ? JSON.stringify(value) : value;
}

async function main(): Promise<void> {
    const types = process.argv.slice(2).filter((argument) => !argument.startsWith("-"));
    const config = loadConfig();
    const { db, close } = createDatabase(config);
    const jobs = await BullJobs.connect(config, logger);

    try {
        // Live containers only. A soft-deleted one has no row to repair — the sweep deletes those —
        // and enqueueing it would spend a job discovering that.
        const rows = await db.execute<{ id: string; type: string }>(
            types.length > 0
                ? sql`select id, type from container where deleted_at is null and type in ${types} order by updated_at desc`
                : sql`select id, type from container where deleted_at is null order by updated_at desc`
        );

        if (rows.length === 0) {
            logger.info(types.length > 0 ? `no containers of ${types.join(", ")}` : "no containers to index");
            return;
        }

        const counts = new Map<string, number>();
        for (const row of rows) {
            await jobs.enqueue("index", { containerId: row.id }, { key: row.id });
            counts.set(row.type, (counts.get(row.type) ?? 0) + 1);
        }

        for (const [type, count] of [...counts].sort((left, right) => right[1] - left[1])) {
            logger.info(`  ${type}: ${count}`);
        }
        logger.info(`queued ${rows.length} containers for reindexing`);
        // Queued, not done: the server drains these in the background, and a large instance takes a
        // while. `jobs.idle()` would wait on a queue this process is not the worker for.
    } finally {
        await jobs.close();
        await close();
    }
}

await main();
