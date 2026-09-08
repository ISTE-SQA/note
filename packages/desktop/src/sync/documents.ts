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
 * Storage is a snapshot per document **plus a short log of what has happened since it** — the same
 * shape the server's `CrdtService` uses, and here for the same reason. A snapshot per keystroke would
 * export the whole document per keystroke; a snapshot every few seconds is cheap and leaves a window
 * in which an edit exists only in memory. The log closes that window at the cost of one small write:
 * the bytes being applied are already in hand, so appending them costs nothing to produce.
 *
 * ### Three things this has to get right, each of which it once did not
 *
 * - **"Nothing changed" is a real answer.** `export({ mode: "update", from })` never returns zero
 *   bytes — an update carrying no operations is still twenty-two bytes of framing — so a byte length
 *   cannot tell an echo from an edit. {@link beyond} compares version vectors, which can. The
 *   client's own peer has always done it this way (`client/src/lib/document.ts`).
 * - **Work that has not reached the server has to be findable after a relaunch.** Upstream
 *   subscriptions live in the gateway's memory, so a process that starts fresh is watching nothing
 *   and has no reason to offer anybody the week of typing on its disk. {@link unsent} is that reason:
 *   a document with local operations the server has never acknowledged says so, durably, until a
 *   reconcile proves otherwise.
 * - **A local write is not always an `apply`.** Structural changes offline (ADR 0046) mutate a tree
 *   document in place, and did so through {@link open} — which this class never hears about, so the
 *   change was neither saved nor marked. {@link edit} is the door for those.
 */

/** How many applied updates a document takes before its snapshot is written again. */
const snapshotAfterUpdates = 25;
/** …and how long it may go without a fresh snapshot regardless of how quiet it is. */
const snapshotAfterMs = 5_000;

const key = (containerId: string, kind: DocKind): string => `crdt:${kind}:${containerId}`;
/** Where an update waits until the next snapshot folds it in. Zero-padded so the keys sort in order. */
const logPrefix = (containerId: string, kind: DocKind): string => `crdt-log:${kind}:${containerId}:`;
const logKey = (containerId: string, kind: DocKind, seq: number): string =>
    `${logPrefix(containerId, kind)}${String(seq).padStart(12, "0")}`;
/** The mark that says this document holds work the server has not acknowledged. See {@link unsent}. */
const unsentPrefix = "crdt-unsent:";
const unsentKey = (containerId: string, kind: DocKind): string => `${unsentPrefix}${kind}:${containerId}`;

/** Every stored path this class owns, for the callers that have to delete a container's traces. */
export function documentPaths(containerId: string): string[] {
    return (["content", "tree"] as const).flatMap((kind) => [key(containerId, kind), logPrefix(containerId, kind)]);
}

/**
 * Whether `doc` holds operations `base` does not.
 *
 * The question every "did anything change" in this file is really asking, and the one a byte length
 * answers wrong every single time. `undefined` from `compare` means the two are concurrent, which
 * still means there are operations the base has not got.
 */
export function beyond(doc: LoroDoc, base: VersionVector): boolean {
    const ordering = doc.oplogVersion().compare(base);
    return ordering === undefined || ordering > 0;
}

interface Entry {
    doc: LoroDoc;
    containerId: string;
    kind: DocKind;
    /** Rewritten when this reaches {@link snapshotAfterUpdates}. */
    unsaved: number;
    savingAt: ReturnType<typeof setTimeout> | undefined;
    /** The next sequence number for this document's update log. */
    nextSeq: number;
    /** Whether the mark is already on disk, so a burst of typing is one write rather than one each. */
    marked: boolean;
    /**
     * Whether anything in the log arrived before the operations it depends on.
     *
     * A snapshot **drops** operations Loro is still holding as pending, so folding the log into one
     * and deleting it would lose them. Rare to the point of theoretical on an ordered socket, and
     * cheap to be right about: the log simply is not cleared while any of it is unresolved.
     */
    pending: boolean;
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
    /**
     * Told when this process changes a document **itself**, with the bytes to send.
     *
     * A window's update arrives at the gateway, which applies it and forwards it in the same breath.
     * A structural change (ADR 0046) has no such carrier: it is made here, in the main process, by
     * code that has never heard of a socket — so the only thing that ever put a move or a trashing on
     * the wire was the reconcile that follows a *subscribe*, and the only thing that subscribes is a
     * reconnection.
     *
     * That is fine on a train and wrong the moment the offline path is reached for any other reason.
     * `LocalOrigin` falls back to it whenever the request **could not be made**, which includes a
     * timeout, a refused connection and a proxy hiccup with the socket sitting there perfectly open:
     * the change was then durable, marked, and waiting for a reconnection that was never going to
     * happen. A random walk found it as two machines that agreed on their history and disagreed
     * about where a container was.
     */
    private edited: ((containerId: string, kind: DocKind, payload: Uint8Array) => void) | undefined;

    constructor(
        private readonly store: LocalStore,
        private readonly log: Logger
    ) {}

    /** Registers the one listener there is. The projection is the only caller. */
    onChanged(watcher: (containerId: string) => void): void {
        this.watcher = watcher;
    }

    /** Registers who carries an edit made here. The gateway is the only caller. See {@link edited}. */
    onEdited(listener: (containerId: string, kind: DocKind, payload: Uint8Array) => void): void {
        this.edited = listener;
    }

    /** The document, loaded from the store the first time it is asked for. */
    open(containerId: string, kind: DocKind): LoroDoc {
        return this.entry(containerId, kind).doc;
    }

    has(containerId: string, kind: DocKind): boolean {
        return this.entries.has(key(containerId, kind)) || this.store.get(key(containerId, kind)) !== undefined;
    }

    /**
     * Folds in bytes that came from **elsewhere** — the server, or a snapshot of one — and answers
     * whether anything actually changed.
     *
     * "Nothing changed" is the common case and matters: it is how an echo of this peer's own work
     * coming back from the server is recognised without any bookkeeping about who sent what. Nothing
     * here marks the document as holding unsent work, because by construction the sender has it.
     */
    apply(containerId: string, kind: DocKind, payload: Uint8Array): boolean {
        return this.fold(containerId, kind, payload, false);
    }

    /**
     * Folds in bytes made **here** — a window's update, or a restore's document — and marks the
     * document as holding work the server has not acknowledged.
     *
     * The mark is the whole difference. Without it, an edit made offline is indistinguishable from
     * one the server sent us the moment this process restarts, and nothing ever offers it upstream.
     */
    applyLocal(containerId: string, kind: DocKind, payload: Uint8Array): boolean {
        return this.fold(containerId, kind, payload, true);
    }

    /**
     * Changes a document in place, here, and records that it happened.
     *
     * The structural writes (ADR 0046) are the callers: a move and a trashing are a mutation of a
     * tree document rather than bytes arriving from anywhere. They used to reach for {@link open} and
     * commit on the document directly, which this class never heard about — so the change was not
     * written down, was not offered to the server, and did not survive `flush()` on quit, because
     * `flush` writes documents with unsaved work and this one was not counted as having any.
     */
    edit(containerId: string, kind: DocKind, mutate: (doc: LoroDoc) => void): boolean {
        const entry = this.entry(containerId, kind);
        const before = entry.doc.oplogVersion();
        mutate(entry.doc);
        entry.doc.commit();
        if (!beyond(entry.doc, before)) {
            return false;
        }
        const payload = entry.doc.export({ mode: "update", from: before });
        this.record(entry, payload, false);
        this.mark(entry);
        this.touch(entry);
        if (kind === "content") {
            this.watcher?.(containerId);
        }
        // Written down first, and only then handed to whatever might carry it — the same order the
        // gateway keeps for a window's update, and for the same reason.
        this.edited?.(containerId, kind, payload);
        return true;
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
     *
     * **`undefined` is a real answer and used to be unreachable.** An export with nothing in it is
     * still twenty-two bytes, so a length test said "the server is missing something" on every
     * reconnect of every document — one junk update per subscription per reconnect, each of which the
     * platform writes to its update log, fans out to everybody else watching, and settles, which
     * re-derives that container's text projection and re-indexes it. A laptop whose network flaps
     * re-indexed its whole working set on the instance, repeatedly, for nothing.
     *
     * Answering `undefined` is also what clears the {@link unsent} mark: at that moment the server
     * has demonstrably got everything this peer holds.
     */
    reconcile(containerId: string, kind: DocKind, serverVersion: Uint8Array): Uint8Array | undefined {
        const entry = this.entry(containerId, kind);
        let vector: VersionVector;
        try {
            vector = VersionVector.decode(serverVersion);
        } catch {
            return entry.doc.export({ mode: "snapshot" });
        }
        if (!beyond(entry.doc, vector) && !entry.pending) {
            // Cleared only when there is genuinely nothing left here that the server has not got.
            // An operation Loro is holding for a dependency is invisible to a version vector — it is
            // not in `oplogVersion` — so a document with one would otherwise report itself level and
            // drop the only mark that would ever have offered it again.
            this.unmark(entry);
            return undefined;
        }
        return entry.doc.export({ mode: "update", from: vector });
    }

    /**
     * The documents holding work the server has not been shown, so a fresh process can offer it.
     *
     * This is the durable half of a claim the gateway made only in memory. Its upstream subscriptions
     * are built by windows subscribing, so after a relaunch it watches nothing — and a week of
     * offline typing sat in the copy until somebody happened to open that document again. A tree
     * document was worse, because no window ever subscribes to one: a move or a deletion made offline
     * (ADR 0046 writes both to the tree document and queues neither) had no way back to the server
     * across a restart at all.
     *
     * Read from the store rather than from memory, because the process that made the marks is gone.
     */
    unsent(): { containerId: string; kind: DocKind }[] {
        return this.store.metaKeys(unsentPrefix).flatMap((stored) => {
            const rest = stored.slice(unsentPrefix.length);
            const separator = rest.indexOf(":");
            const kind = rest.slice(0, separator);
            const containerId = rest.slice(separator + 1);
            if ((kind !== "content" && kind !== "tree") || !containerId) {
                return [];
            }
            return [{ containerId, kind }];
        });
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

    /**
     * Drops a document entirely, because its container is gone.
     *
     * A deletion on the server is a deletion here (ADR 0041), and for a whole release this was the one
     * kind of row the sweep could not reach: `forgetContainer` deletes what is under
     * `/api/containers/<id>/`, and a document is not stored under a URL at all.
     */
    forget(containerId: string, kind?: DocKind): void {
        for (const one of kind ? [kind] : (["content", "tree"] as const)) {
            const entry = this.entries.get(key(containerId, one));
            if (entry) {
                clearTimeout(entry.savingAt);
                this.entries.delete(key(containerId, one));
            }
            this.store.forget(key(containerId, one));
            for (const path of this.store.pathsUnder(logPrefix(containerId, one))) {
                this.store.forget(path);
            }
            this.store.forgetMeta(unsentKey(containerId, one));
        }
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

    private fold(containerId: string, kind: DocKind, payload: Uint8Array, local: boolean): boolean {
        const entry = this.entry(containerId, kind);
        const before = entry.doc.oplogVersion();
        let pending: boolean;
        try {
            // `pending` is Loro's own word for an operation whose dependency has not arrived: it is
            // held, applied to nothing, and invisible to `oplogVersion`. Read here because it is the
            // one thing a version vector cannot be asked about afterwards.
            const status = entry.doc.import(payload) as { pending?: unknown } | undefined;
            pending = status?.pending !== undefined && status.pending !== null;
        } catch (error) {
            this.log.warn({ err: error, containerId, kind }, "an update could not be applied");
            return false;
        }
        if (!beyond(entry.doc, before) && !pending) {
            return false;
        }
        // Written down before anything else happens with it. That order is the durability claim the
        // gateway makes about a window's update: a crash between here and the send loses nothing,
        // because the send is what gets retried on reconnect.
        this.record(entry, payload, pending);
        if (local) {
            this.mark(entry);
        }
        if (!beyond(entry.doc, before)) {
            // Held for a dependency that has not arrived. It is on disk, and it is not a change yet.
            return false;
        }
        this.touch(entry);
        if (kind === "content") {
            this.watcher?.(containerId);
        }
        return true;
    }

    /** Appends one update to the document's log, which is what makes it durable now rather than soon. */
    private record(entry: Entry, payload: Uint8Array, pending: boolean): void {
        entry.pending ||= pending;
        try {
            this.store.put(logKey(entry.containerId, entry.kind, entry.nextSeq), {
                status: 200,
                contentType: "application/octet-stream",
                body: Buffer.from(payload)
            });
            entry.nextSeq += 1;
        } catch (error) {
            // The snapshot is still coming, so this is a shorter window rather than no protection.
            this.log.error({ err: error, containerId: entry.containerId }, "could not log an update");
        }
    }

    private mark(entry: Entry): void {
        if (entry.marked) {
            return;
        }
        entry.marked = true;
        this.store.setMeta(unsentKey(entry.containerId, entry.kind), "1");
    }

    private unmark(entry: Entry): void {
        entry.marked = false;
        this.store.forgetMeta(unsentKey(entry.containerId, entry.kind));
    }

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
        // And whatever happened after that snapshot was taken, in the order it happened. This is the
        // half that survives a crash: an edit is in here the moment it is applied.
        let nextSeq = 0;
        // Carried across the reload as well, or the first snapshot after it would fold in a log that
        // is still holding something the snapshot cannot express, and then delete it.
        let pending = false;
        for (const path of this.store.pathsUnder(logPrefix(containerId, kind)).sort()) {
            nextSeq = Math.max(nextSeq, Number(path.slice(path.lastIndexOf(":") + 1)) + 1);
            const update = this.store.get(path);
            if (!update) {
                continue;
            }
            try {
                const status = doc.import(update.body) as { pending?: unknown } | undefined;
                pending ||= status?.pending !== undefined && status.pending !== null;
            } catch (error) {
                this.log.warn({ err: error, containerId, kind, path }, "a logged update could not be replayed");
            }
        }
        const entry: Entry = {
            doc,
            containerId,
            kind,
            unsaved: 0,
            savingAt: undefined,
            nextSeq,
            marked: this.store.meta(unsentKey(containerId, kind)) !== undefined,
            pending
        };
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
            // A burst of typing is one snapshot. The log is what makes that safe: the burst itself is
            // already on disk, and this only decides when the cheaper form of it is written.
            entry.savingAt = setTimeout(() => this.save(entry), snapshotAfterMs);
            entry.savingAt.unref?.();
        }
    }

    private save(entry: Entry): void {
        clearTimeout(entry.savingAt);
        entry.savingAt = undefined;
        const written = entry.nextSeq;
        try {
            this.store.put(key(entry.containerId, entry.kind), {
                status: 200,
                contentType: "application/octet-stream",
                body: Buffer.from(entry.doc.export({ mode: "snapshot" }))
            });
        } catch (error) {
            this.log.error({ err: error, containerId: entry.containerId }, "could not save a document");
            // Left counted as unsaved, and the log left where it is: the next update tries again.
            return;
        }
        entry.unsaved = 0;
        if (entry.pending) {
            /*
             * A snapshot does not carry operations Loro is still holding for a dependency, so while
             * there are any, the log is the only place they exist and it is kept.
             *
             * Asked exactly rather than assumed, because "kept for ever" is the other way to get this
             * wrong: the probe reads the snapshot back and compares, so the log is cleared the first
             * time the missing dependency has arrived and everything folded in. One extra import, on
             * a path that is only reached by a document that has had an out-of-order arrival at all.
             */
            const probe = new LoroDoc();
            try {
                probe.import(this.store.get(key(entry.containerId, entry.kind))?.body ?? new Uint8Array());
            } catch {
                return;
            }
            if (beyond(entry.doc, probe.oplogVersion())) {
                return;
            }
            entry.pending = false;
        }
        // Only what the snapshot has certainly folded in — anything logged since is still the log's.
        for (const path of this.store.pathsUnder(logPrefix(entry.containerId, entry.kind))) {
            if (Number(path.slice(path.lastIndexOf(":") + 1)) < written) {
                this.store.forget(path);
            }
        }
    }
}
