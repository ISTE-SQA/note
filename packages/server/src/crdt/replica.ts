import { LoroDoc } from "loro-crdt";
import type { DocKind } from "./service.js";

/**
 * One resident replica: a Loro document this process holds in memory, with the bookkeeping
 * `CrdtService` keeps beside it — how far into the log it has read, when it is due a snapshot, the
 * lock that serialises work on it, and its pending settle. A module of its own so the log's queries
 * can take a replica without reaching into the service.
 */
export interface Entry {
    doc: LoroDoc;
    containerId: string;
    kind: DocKind;
    /** Highest `crdt_update.seq` this in-memory document has seen. */
    throughSeq: bigint;
    updatesSinceSnapshot: number;
    firstUnsnapshottedAt: number | undefined;
    lastAccess: number;
    /** Serialises loads and applications for one document; Loro documents are not reentrant. */
    lock: Promise<unknown>;
    /**
     * Settles when the document holds what the database held — at once for a document this process
     * made. Every caller of `CrdtService.entry` (service.ts) waits on it, including one that finds the entry
     * already registered: `exportFrom` and `version` take no lock, so without it the second of two
     * concurrent subscribers was handed the blank document and an empty version vector.
     */
    loaded: Promise<void>;
    /** Pending settle notification, reset by every update in the burst. */
    settleTimer: ReturnType<typeof setTimeout> | undefined;
    /** Serialises settle listeners for one document, so two never derive from it at once. */
    settling: Promise<unknown>;
    /**
     * One caller-owned value derived from this document, kept across the server's own mutations and
     * dropped the moment anything imports into it. See `CrdtService.view` (service.ts).
     */
    view: unknown;
}

/** The key a replica is registered under, and every per-document map beside it. */
export const key = (containerId: string, kind: DocKind): string => `${containerId}:${kind}`;

/** An empty document's entry, not yet registered. */
export function blankEntry(containerId: string, kind: DocKind): Entry {
    return {
        doc: new LoroDoc(),
        containerId,
        kind,
        throughSeq: 0n,
        updatesSinceSnapshot: 0,
        firstUnsnapshottedAt: undefined,
        lastAccess: Date.now(),
        lock: Promise.resolve(),
        loaded: Promise.resolve(),
        settleTimer: undefined,
        settling: Promise.resolve(),
        view: undefined
    };
}
