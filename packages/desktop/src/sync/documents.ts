import { LoroDoc, VersionVector } from "loro-crdt";
import type { DocKind } from "@note/protocol";
import type { LocalStore } from "../store/store.js";
import type { Logger } from "../logger.js";

/**
 * The desktop app's Loro peer, and where it keeps what it knows (ADR 0042).
 *
 * The renderer is a peer, this is a peer, and the server is a peer — three in a chain, which is a
 * thing CRDTs are for. The reason for the one in the middle is durability: an edit is safe the moment
 * it reaches this process, whether or not any window still holds the document, which is the whole of
 * what PLAN's open work item 8 was about ("an offline edit is lost if the last holder releases the
 * document before the socket returns").
 *
 * Storage is a snapshot per document, rewritten when it has drifted far enough from the last one.
 * That is simpler than the server's snapshot-plus-update-log and is the right trade here: this store
 * holds one user's working set on one machine, nothing replays history from it, and a snapshot is a
 * single sealed value the cache already knows how to keep.
 */

/** How many local commits a document takes before its snapshot is written again. */
const snapshotAfterUpdates = 25;
/** …and how long it may go with unsaved work regardless of how quiet it is. */
const snapshotAfterMs = 5_000;

const key = (containerId: string, kind: DocKind): string => `crdt:${kind}:${containerId}`;

interface Entry {
    doc: LoroDoc;
    containerId: string;
    kind: DocKind;
    /** Rewritten when this reaches {@link snapshotAfterUpdates}. */
    unsaved: number;
    savingAt: ReturnType<typeof setTimeout> | undefined;
    /**
     * Everything at or below this the **server** is known to have. Updated when it answers a
     * subscribe, and what a reconnect reconciles against — rather than a queue we kept, which is the
     * thing that can drift.
     */
    serverHas: VersionVector | undefined;
}

export class LocalDocuments {
    private readonly entries = new Map<string, Entry>();
    /**
     * Told whenever a container's **text** actually moves, so the offline index can read it again
     * (ADR 0061).
     *
     * `content` only: the tree document describes the hierarchy and holds no indexed text, which is
     * the same filter the server's indexer applies to its own settle hook. And only when something
     * changed — an echo of this peer's own update coming back from the server is not a reason to
     * re-read a document.
     */
    private watcher: ((containerId: string) => void) | undefined;

    constructor(
        private readonly store: LocalStore,
        private readonly log: Logger
    ) {}

    /** Registers the one listener there is. The projection is the only caller. */
    onChanged(watcher: (containerId: string) => void): void {
        this.watcher = watcher;
    }

    /** The document, loaded from the store the first time it is asked for. */
    open(containerId: string, kind: DocKind): LoroDoc {
        return this.entry(containerId, kind).doc;
    }

    has(containerId: string, kind: DocKind): boolean {
        return this.entries.has(key(containerId, kind)) || this.store.get(key(containerId, kind)) !== undefined;
    }

    /**
     * Folds bytes in, from either direction, and answers whether anything actually changed.
     *
     * "Nothing changed" is the common case and matters: it is how an echo — this peer's own update
     * coming back from the server — is recognised without any bookkeeping about who sent what.
     */
    apply(containerId: string, kind: DocKind, payload: Uint8Array): boolean {
        const entry = this.entry(containerId, kind);
        const before = entry.doc.oplogVersion();
        try {
            entry.doc.import(payload);
        } catch (error) {
            this.log.warn({ err: error, containerId, kind }, "an update could not be applied");
            return false;
        }
        const changed = entry.doc.export({ mode: "update", from: before }).length > 0;
        if (changed) {
            this.touch(entry);
            if (kind === "content") {
                this.watcher?.(containerId);
            }
        }
        return changed;
    }

    /** A full snapshot, for handing a fresh peer everything at once. */
    snapshot(containerId: string, kind: DocKind): Uint8Array {
        return this.entry(containerId, kind).doc.export({ mode: "snapshot" });
    }

    /** Everything this peer has that the given version vector does not. */
    since(containerId: string, kind: DocKind, from: Uint8Array | undefined): Uint8Array {
        const entry = this.entry(containerId, kind);
        if (!from) {
            return entry.doc.export({ mode: "snapshot" });
        }
        try {
            return entry.doc.export({ mode: "update", from: VersionVector.decode(from) });
        } catch {
            // A version vector we cannot parse is not worth failing over; a snapshot converges too.
            return entry.doc.export({ mode: "snapshot" });
        }
    }

    version(containerId: string, kind: DocKind): Uint8Array {
        return this.entry(containerId, kind).doc.oplogVersion().encode();
    }

    /**
     * Records what the server said it had, and answers with everything it is missing.
     *
     * This is the reconnect, in one call. A laptop that has been shut for a week comes back, says what
     * it has, is told what the server has, and the difference in each direction is one export — no
     * queue of pending updates to replay, and therefore nothing that can be replayed twice or lost.
     */
    reconcile(containerId: string, kind: DocKind, serverVersion: Uint8Array): Uint8Array | undefined {
        const entry = this.entry(containerId, kind);
        let vector: VersionVector;
        try {
            vector = VersionVector.decode(serverVersion);
        } catch {
            return entry.doc.export({ mode: "snapshot" });
        }
        entry.serverHas = vector;
        const missing = entry.doc.export({ mode: "update", from: vector });
        return missing.length > 0 ? missing : undefined;
    }

    /**
     * The tree documents this peer holds, resident or stored.
     *
     * Offline there is no ACL to ask which document a container belongs to, so the answer is "the one
     * that has a node for it" — and this is the list to look through. See `store/containers.ts`.
     */
    trees(): string[] {
        const resident = [...this.entries.values()]
            .filter((entry) => entry.kind === "tree")
            .map((entry) => entry.containerId);
        const stored = this.store
            .paths()
            .filter((path) => path.startsWith("crdt:tree:"))
            .map((path) => path.slice("crdt:tree:".length));
        return [...new Set([...resident, ...stored])];
    }

    /** Writes every document that has unsaved work. Called on quit. */
    flush(): void {
        for (const entry of this.entries.values()) {
            if (entry.unsaved > 0) {
                this.save(entry);
            }
        }
    }

    // --- internals --------------------------------------------------------------------------------

    private entry(containerId: string, kind: DocKind): Entry {
        const id = key(containerId, kind);
        const existing = this.entries.get(id);
        if (existing) {
            return existing;
        }
        const doc = new LoroDoc();
        const stored = this.store.get(id);
        if (stored) {
            try {
                doc.import(stored.body);
            } catch (error) {
                this.log.warn({ err: error, containerId, kind }, "a stored document could not be read");
            }
        }
        const entry: Entry = { doc, containerId, kind, unsaved: 0, savingAt: undefined, serverHas: undefined };
        this.entries.set(id, entry);
        return entry;
    }

    private touch(entry: Entry): void {
        entry.unsaved += 1;
        if (entry.unsaved >= snapshotAfterUpdates) {
            this.save(entry);
            return;
        }
        if (!entry.savingAt) {
            // A burst of typing is one write, and a document that goes quiet with three characters in
            // it is still written — which is the case that matters, because it is the one where the
            // laptop lid comes down next.
            entry.savingAt = setTimeout(() => this.save(entry), snapshotAfterMs);
            entry.savingAt.unref?.();
        }
    }

    private save(entry: Entry): void {
        clearTimeout(entry.savingAt);
        entry.savingAt = undefined;
        entry.unsaved = 0;
        try {
            this.store.put(key(entry.containerId, entry.kind), {
                status: 200,
                contentType: "application/octet-stream",
                body: Buffer.from(entry.doc.export({ mode: "snapshot" }))
            });
        } catch (error) {
            this.log.error({ err: error, containerId: entry.containerId }, "could not save a document");
        }
    }
}
