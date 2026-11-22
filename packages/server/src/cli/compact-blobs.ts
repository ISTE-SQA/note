import { worthAttempting } from "@note/compression";
import { sql } from "drizzle-orm";
import { BlobService } from "../blobs/service.js";
import { BlobStorage } from "../blobs/storage.js";
import { loadConfig } from "../config.js";
import { AclService } from "../containers/acl.js";
import { ContainerTypeRegistry } from "../containers/registry.js";
import { createDatabase, type Database } from "../db/index.js";
import { BullJobs } from "../jobs/queue.js";
import type { Logger } from "../logger.js";

/**
 * Stores this instance's existing files compressed, **now**, with somebody watching (ADR 0005).
 *
 *     npm run -w @note/server compact-blobs              # say what would happen, change nothing
 *     npm run -w @note/server compact-blobs --yes        # do it, to completion
 *     npm run -w @note/server compact-blobs --undo --yes # put every compacted blob back
 *     npm run -w @note/server compact-blobs --reconsider # forget what was decided, so a run tries again
 *
 * ### Why this exists rather than only the background sweep
 *
 * A server from before ADR 0005 reads `storage_key` and has never heard of `encoding`, so a compacted
 * row reaches it as a zstd frame it answers as though it were the PDF — a corrupt download with a 200
 * on it. That makes the *automatic* sweep unsafe during the one rollout that introduces the column,
 * because a deploy runs both versions at once, which is why `BLOB_COMPACTION_ENABLED` is off by
 * default.
 *
 * A flag somebody has to remember to turn on is a poor answer to that, so this is the other half: a
 * run an operator starts deliberately, against an instance they have taken down, which finishes
 * before anything serves again. `docs/runbooks/enable-blob-compression.md` is the procedure, written
 * to be followed by an agent.
 *
 * It ignores `BLOB_COMPACTION_ENABLED` on purpose. The flag governs what an instance does on its own
 * while it is serving; this is a person at a terminal, and typing the command is the consent the flag
 * stands in for.
 *
 * ### What `--undo` is for
 *
 * Going back to a release that predates the column. ADR 0005 says reversing this is a script rather
 * than a migration, because a blob's canonical key is a pure function of a digest the platform
 * verified on the way in; this is that script. Usually it is only a repoint — the object compaction
 * replaced is still in the bucket until the collector's grace period is up — and after that it
 * decompresses the file and writes it back. Either way what is left is exactly the bytes that were
 * uploaded, under the key those bytes hash to.
 *
 * ### What `--reconsider` is for
 *
 * `compacted_at` is the record that a blob has been looked at, whatever was decided — without it a
 * sweep would read every incompressible object on the instance again every five minutes to learn the
 * same thing. `--undo` deliberately leaves it set, because the point of a rollback is that it stays
 * rolled back.
 *
 * That leaves one dead end: an instance that was undone, and later wants compaction again, would find
 * nothing to do. This clears the stamps so the next run makes the decisions afresh. It is also what to
 * reach for after the denylist changes — a type that used to be skipped is only reconsidered if
 * something forgets that it was.
 *
 * **Nothing here publishes or emits.** It runs outside the server process, so an open browser sees
 * nothing change — which is correct, because from a reader's point of view nothing does.
 */

/** A console in the shape the services want. Same shape as `purge-trash.ts` beside it. */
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

/** A structured log argument flattened to one line, the way a terminal reads it. */
function readable(value: unknown): unknown {
    return typeof value === "object" && value !== null ? JSON.stringify(value) : value;
}

const mib = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)} MiB`;

interface Candidate extends Record<string, unknown> {
    content_type: string;
    n: number;
    bytes: number;
}

/** Reads the arguments, builds the blob service, and runs the one mode asked for. */
async function main(): Promise<void> {
    const go = process.argv.includes("--yes");
    const undo = process.argv.includes("--undo");
    const reconsider = process.argv.includes("--reconsider");

    // Deliberately overridden: see the note above. The flag is about what an instance does unattended.
    const config = { ...loadConfig(), BLOB_COMPACTION_ENABLED: true };
    const { db, close } = createDatabase(config);
    const jobs = await BullJobs.connect(config, logger);
    const storage = new BlobStorage(config, logger);
    const containerTypes = new ContainerTypeRegistry(db, logger);
    const acl = new AclService(db, containerTypes, logger);
    const blobs = new BlobService(db, storage, acl, jobs, config, logger);

    try {
        const compressedNow = await reportState(db);
        if (undo) {
            await runUndo(go, compressedNow, blobs, config.BLOB_GC_GRACE_SECONDS);
            return;
        }
        if (reconsider) {
            await runReconsider(go, db);
            return;
        }
        await reportCandidates(db);
        if (!go) {
            console.log("\nnothing was changed. Re-run with --yes to compact.");
            return;
        }
        await compactAll(db, blobs);
    } finally {
        storage.close();
        await jobs.close();
        await close();
    }
}

/** Prints how this instance stores its blobs now, and answers how many are compressed. */
async function reportState(db: Database): Promise<number> {
    const [state] = await db.execute<{ compressed: number; plain: number; saved: number }>(sql`
        select
            count(*) filter (where encoding <> 'identity')::int as compressed,
            count(*) filter (where encoding = 'identity')::int as plain,
            coalesce(sum(size - coalesce(stored_size, size)), 0)::bigint as saved
        from blob where status = 'ready'`);
    console.log(
        `this instance: ${state?.plain ?? 0} stored as they arrived, ` +
            `${state?.compressed ?? 0} compressed, ${mib(Number(state?.saved ?? 0))} saved so far`
    );
    return state?.compressed ?? 0;
}

/** `--undo`: say what would be restored, or (with `--yes`) put every compacted blob back. */
async function runUndo(go: boolean, compressed: number, blobs: BlobService, graceSeconds: number): Promise<void> {
    if (!go) {
        console.log(
            `\nwould restore ${compressed} blobs to the bytes that were uploaded.` +
                "\nnothing was changed. Re-run with --undo --yes to do it."
        );
        return;
    }
    const restored = await blobs.uncompact();
    console.log(`restored ${restored} blobs`);
    console.log(
        "the objects they were compacted into are left for the orphan collector, which takes " +
            `them after BLOB_GC_GRACE_SECONDS (${graceSeconds}s).`
    );
}

/** `--reconsider`: say how many decisions would be forgotten, or (with `--yes`) forget them. */
async function runReconsider(go: boolean, db: Database): Promise<void> {
    const [stamped] = await db.execute<{ n: number }>(sql`
        select count(*)::int as n from blob where compacted_at is not null and encoding = 'identity'`);
    if (!go) {
        console.log(
            `\nwould forget the decision taken about ${stamped?.n ?? 0} blobs, so that the next ` +
                "run reads them and decides again.\nnothing was changed. Re-run with --reconsider --yes."
        );
        return;
    }
    // Only the ones stored as they arrived. A compacted row has been acted on, not merely
    // decided about, and clearing its stamp would say a compressed object is uncompacted.
    await db.execute(sql`update blob set compacted_at = null where encoding = 'identity'`);
    console.log(`forgot the decision taken about ${stamped?.n ?? 0} blobs`);
}

/** Prints what a compaction run would read and what it would skip, per content type. */
async function reportCandidates(db: Database): Promise<void> {
    // What the sweep would consider, grouped the way somebody deciding whether to run it wants to
    // see it. The denylist is applied here rather than in SQL so that there is one list and this
    // cannot drift from what the sweep will actually do.
    const rows = await db.execute<Candidate>(sql`
        select content_type, count(*)::int as n, coalesce(sum(size), 0)::bigint as bytes
        from blob
        where status = 'ready' and encoding = 'identity' and compacted_at is null and size >= 4096
        group by content_type order by sum(size) desc`);

    let attempts = 0;
    let attemptBytes = 0;
    let skipped = 0;
    console.log("\nwhat a run would read:");
    for (const row of rows) {
        const attempting = worthAttempting(row.content_type);
        if (attempting) {
            attempts += Number(row.n);
            attemptBytes += Number(row.bytes);
        } else {
            skipped += Number(row.n);
        }
        console.log(
            `  ${row.content_type.slice(0, 40).padEnd(40)} ${String(row.n).padStart(7)} ` +
                `${mib(Number(row.bytes)).padStart(12)}  ${attempting ? "attempt" : "skip (already compressed)"}`
        );
    }
    console.log(
        `\n${attempts} blobs (${mib(attemptBytes)}) would be read and tried; ` +
            `${skipped} skipped on their content type without being read.`
    );
}

/** Compacts batch after batch until nothing is left to consider, then prints what was saved. */
async function compactAll(db: Database, blobs: BlobService): Promise<void> {
    // To completion, rather than the one batch the background sweep takes. The point of running
    // this by hand is that it is finished when it returns.
    let compressed = 0;
    for (;;) {
        const done = await blobs.compact();
        compressed += done;
        const [left] = await db.execute<{ n: number }>(sql`
            select count(*)::int as n from blob
            where status = 'ready' and compacted_at is null`);
        const remaining = Number(left?.n ?? 0);
        console.log(`  compacted ${compressed} so far; ${remaining} left to consider`);
        if (remaining === 0) {
            break;
        }
    }

    const [after] = await db.execute<{ saved: number }>(sql`
        select coalesce(sum(size - coalesce(stored_size, size)), 0)::bigint as saved
        from blob where status = 'ready'`);
    console.log(`\ndone. ${compressed} blobs compressed; ${mib(Number(after?.saved ?? 0))} saved in total.`);
    console.log("set BLOB_COMPACTION_ENABLED=true so that files uploaded from now on are compressed too.");
}

await main();
