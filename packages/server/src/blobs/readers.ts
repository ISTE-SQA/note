import { and, desc, eq } from "drizzle-orm";
import type { AclService } from "../containers/acl.js";
import type { Database } from "../db/index.js";
import { blobReferences } from "../db/schema.js";
import type { Logger } from "../logger.js";

/**
 * How many of a file's homes are asked about when its safety flag changes (2026-12-14).
 *
 * A file is shared by content address, so one signature image can be referenced by thousands of
 * mails, and every reader connected to an instance costs one batched permission walk over the homes.
 * The same bound trashing puts on its collateral: past it the newest homes are kept, because a
 * container created lately is the likeliest to be open, and the drop is logged. A reader reached
 * only through an older home learns the flag on their next read, as everybody did before.
 */
export const safetyFanOutHomes = 500;

/** The verified homes of a file, newest first, at most {@link safetyFanOutHomes}; logged when cut. */
async function homesOf(db: Database, log: Logger, blobId: string): Promise<string[]> {
    const rows = await db
        .selectDistinct({ containerId: blobReferences.containerId })
        .from(blobReferences)
        // An unverified reference is an upload ticket's claim, not possession: counting it would let a
        // ticket naming somebody else's digest hear about their file (see `BlobService.reachable`).
        .where(and(eq(blobReferences.blobId, blobId), eq(blobReferences.verified, true)))
        // Container ids are UUIDv7, so this is newest first, off `blob_reference_unique`.
        .orderBy(desc(blobReferences.containerId))
        .limit(safetyFanOutHomes + 1);
    if (rows.length > safetyFanOutHomes) {
        log.warn(
            { blobId, cap: safetyFanOutHomes },
            "a file's safety change reached only its newest homes; other readers see it on their next read"
        );
        rows.length = safetyFanOutHomes;
    }
    return rows.map((row) => row.containerId);
}

/**
 * Which of `candidates` may read at least one container that holds `blobId` — the people who may be
 * told the file's safety flag changed (2026-12-14).
 *
 * Asked of the guard, {@link AclService.filterReadable}, once per person over all the homes at once,
 * so nobody hears about a file through a container they cannot read. Never throws: a push that fails
 * is logged and tells nobody further, and each of them sees the flag on their next read.
 */
export async function readersOfBlob(
    db: Database,
    acl: AclService,
    log: Logger,
    blobId: string,
    candidates: readonly string[]
): Promise<Set<string>> {
    const readers = new Set<string>();
    if (candidates.length === 0) {
        return readers;
    }
    try {
        const homes = await homesOf(db, log, blobId);
        if (homes.length === 0) {
            return readers;
        }
        for (const userId of new Set(candidates)) {
            if ((await acl.filterReadable(userId, homes)).size > 0) {
                readers.add(userId);
            }
        }
    } catch (error) {
        log.error({ err: error, blobId }, "could not work out who may hear of a file's safety change");
    }
    return readers;
}
