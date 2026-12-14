import type { LoroDoc } from "loro-crdt";
import type { Logger } from "../logger.js";
import type { DocKind } from "./service.js";

/**
 * A value read off a document before and after every write to it, so that a change to it can be
 * attributed to **whoever wrote it** — a fact only the write itself knows, because a settle later sees
 * the document and not the writer.
 *
 * The one watch is a workflow's `enabled` (ADR 0112, security review 2026-12-14 H5): a triggered run
 * acts as the person who turned the workflow on, so the moment `enabled` goes to `true` under a
 * person's update is the moment that person has to be recorded.
 */
export interface WriteWatch {
    /** The document kind it watches. */
    kind: DocKind;
    /** A cheap read of the watched value. Runs inside the document's lock, twice per write. */
    read(doc: LoroDoc): unknown;
    /**
     * The value changed under one write. Awaited inside the document's lock, so two changes are
     * reported in the order they were applied; a throw is logged and does not fail the write, which
     * the log already holds.
     */
    changed(change: WatchedChange): Promise<void>;
}

/** One watched value changing under one write. */
export interface WatchedChange {
    containerId: string;
    /**
     * The signed-in person whose update it was. Undefined for every write that is not a person's —
     * the server's own mutations, a plugin service's write, a copy, a create's first content — which
     * is what lets a watch refuse to attribute anything to them.
     */
    writer: string | undefined;
    before: unknown;
    after: unknown;
}

/** A watch and the value it read before the write. */
export interface Watched {
    watch: WriteWatch;
    before: unknown;
}

/** Every watch of this document's kind, with its value now. Empty, and free, when nothing watches. */
export function readWatches(watches: ReadonlySet<WriteWatch>, kind: DocKind, doc: LoroDoc): Watched[] {
    const read: Watched[] = [];
    for (const watch of watches) {
        if (watch.kind === kind) {
            read.push({ watch, before: watch.read(doc) });
        }
    }
    return read;
}

/** Reports each watched value the write changed to its watch; a watch that throws is logged. */
export async function reportWatches(
    watched: readonly Watched[],
    doc: LoroDoc,
    containerId: string,
    writer: string | undefined,
    log: Logger
): Promise<void> {
    for (const { watch, before } of watched) {
        const after = watch.read(doc);
        if (Object.is(before, after)) {
            continue;
        }
        try {
            await watch.changed({ containerId, writer, before, after });
        } catch (error) {
            log.error({ err: error, containerId }, "a write watch failed");
        }
    }
}
