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
 * - **A local write is not always an `apply`.** Structural changes offline (ADR 0042) mutate a tree
 *   document in place, and did so through {@link open} — which this class never hears about, so the
 *   change was neither saved nor marked. {@link edit} is the door for those.
 */

/** How many applied updates a document takes before its snapshot is written again. */
const snapshotAfterUpdates = 25;
/** …and how long it may go without a fresh snapshot regardless of how quiet it is. */
const snapshotAfterMs = 5_000;

/**
 * How many documents stay in memory (ADR 0041).
 *
 * {@link LocalDocuments.entries} is a cache — every entry is rebuilt from the store's snapshot and
 * the log behind it — but for a long time it was a cache that never dropped anything, so it held
 * every document this process had ever touched. The first copy touches all of them: `backfill`
 * applies a snapshot per container, and the projection opens every content document to index its
 * text. Memory therefore tracked the size of the instance rather than what anybody was reading,
 * which is the same complaint ADR 0041 answered for the database.
 *
 * Measured on this machine with `loro-crdt` as installed, resident bytes per document held: 7.6 KB
 * empty, 11.6 KB for a chat message, 33 KB for a five-kilobyte note, 120 KB for a thirty-kilobyte
 * one. Fifty thousand old messages are most of a gigabyte before anybody has read one.
 *
 * 256 is far above any real working set — the windows that are open, plus one tree document per
 * root for {@link LocalDocuments.trees} to walk — and is 8 MB of notes, 31 MB of the largest
 * documents above. A miss costs one store read and one import, which is what opening a document
 * has always cost on the launch after a restart.
 */
export const residentDocuments = 256;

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
    const version = doc.oplogVersion();
    try {
        const ordering = version.compare(base);
        return ordering === undefined || ordering > 0;
    } finally {
        // Every one of these is a WebAssembly object with a lifetime of its own. See {@link free}.
        version.free();
    }
}

/**
 * Runs `use` on a Loro handle and frees it afterwards, whatever happens.
 *
 * **A handle is not a value.** `doc.getText(…)`, `doc.oplogVersion()` and `VersionVector.decode(…)`
 * each return a WebAssembly object that holds a reference into Rust, and letting one go out of scope
 * frees nothing until a finalizer runs — which may be never. A text handle is the expensive one,
 * because it **pins the document it came from**: `doc.free()` then frees the handle's owner and the
 * memory stays. Measured on this machine, 4,000 documents of 2 KB opened, read and dropped one at a
 * time: 22 KB apiece resident for the life of the process with the handle left to the collector,
 * and nothing measurable with it freed. That is the difference between a bounded cache and a cache
 * that bounds nothing, which is how this was found (ADR 0041).
 */
function free<H extends { free: () => void }, T>(handle: H, use: (handle: H) => T): T {
    try {
        return use(handle);
    } finally {
        handle.free();
    }
}

/**
 * The text of a container's `content` document if this peer holds one, `undefined` if it does not;
 * a document that cannot be read is `undefined` too, logged at debug with `failure` as the message.
 */
export function heldText(
    documents: LocalDocuments,
    containerId: string,
    log: Logger,
    failure: string
): string | undefined {
    if (!documents.has(containerId, "content")) {
        return undefined;
    }
    try {
        return documents.text(containerId);
    } catch (error) {
        log.debug({ err: error, containerId }, failure);
        return undefined;
    }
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

/**
 * This process's Loro peer: the documents it holds, kept on disk and partly in memory. See the
 * module comment.
 */
export class LocalDocuments {
    /**
     * The documents held in memory, coldest first.
     *
     * A `Map` keeps its insertion order, so re-inserting an entry on every use makes the first key
     * the least recently used one and eviction O(1) without a second structure. See
     * {@link residentDocuments} for why anything is dropped at all.
     */
    private readonly entries = new Map<string, Entry>();
    /**
     * Told whenever a container's **text** actually moves, so the offline index can read it again
     * (ADR 0041).
     *
     * `content` only: the tree document describes the hierarchy and holds no indexed text, which is
     * the same filter the server's indexer applies to its own settle hook. And only when something
     * changed — an echo of this peer's own update coming back from the server is not a reason to
     * re-read a document.
     */
    private readonly watchers = new Set<(containerId: string) => void>();
    /**
     * Told when this process changes a document **itself**, with the bytes to send.
     *
     * A window's update arrives at the gateway, which applies it and forwards it in the same breath.
     * A structural change (ADR 0042) has no such carrier: it is made here, in the main process, by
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

    /**
     * Hears every change to a content document on this machine, whoever made it.
     *
     * Two listeners: the projection, which re-indexes the text, and the gateway, which tells the
     * windows that a document they may be drawing the text of has changed (ADR 0135).
     */
    onChanged(watcher: (containerId: string) => void): () => void {
        this.watchers.add(watcher);
        return () => this.watchers.delete(watcher);
    }

    private changed(containerId: string): void {
        for (const watcher of this.watchers) {
            watcher(containerId);
        }
    }

    /** Registers who carries an edit made here. The gateway is the only caller. See {@link edited}. */
    onEdited(listener: (containerId: string, kind: DocKind, payload: Uint8Array) => void): void {
        this.edited = listener;
    }

    /**
     * The document, loaded from the store the first time it is asked for.
     *
     * **Good until the next call into this class.** Since ADR 0041 the cache evicts, and eviction
     * frees the WebAssembly object behind the document — so a caller that keeps one across another
     * `documents.*` call is holding something that may have been freed under it. Read what is wanted
     * and let go; {@link edit} is the door for changing one.
     */
    open(containerId: string, kind: DocKind): LoroDoc {
        return this.entry(containerId, kind).doc;
    }

    /**
     * The text of a container's content document.
     *
     * **The way to read a document's words**, rather than `open(…).getText(…)`, which leaks the whole
     * document — see {@link free}. Three call sites did it the other way, one of them on every
     * container of every projection pass, which is where most of a gigabyte was going.
     */
    text(containerId: string, name = "content"): string {
        return free(this.entry(containerId, "content").doc.getText(name), (text) => text.toString());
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
     * The structural writes (ADR 0042) are the callers: a move and a trashing are a mutation of a
     * tree document rather than bytes arriving from anywhere. They used to reach for {@link open} and
     * commit on the document directly, which this class never heard about — so the change was not
     * written down, was not offered to the server, and did not survive `flush()` on quit, because
     * `flush` writes documents with unsaved work and this one was not counted as having any.
     */
    edit(containerId: string, kind: DocKind, mutate: (doc: LoroDoc) => void): boolean {
        const entry = this.entry(containerId, kind);
        const before = entry.doc.oplogVersion();
        let payload: Uint8Array;
        try {
            mutate(entry.doc);
            entry.doc.commit();
            if (!beyond(entry.doc, before)) {
                return false;
            }
            payload = entry.doc.export({ mode: "update", from: before });
        } finally {
            before.free();
        }
        this.record(entry, payload, false);
        this.mark(entry);
        this.touch(entry);
        if (kind === "content") {
            this.changed(containerId);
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
            return free(VersionVector.decode(from), (vector) => entry.doc.export({ mode: "update", from: vector }));
        } catch {
            // A version vector we cannot parse is not worth failing over; a snapshot converges too.
            return entry.doc.export({ mode: "snapshot" });
        }
    }

    version(containerId: string, kind: DocKind): Uint8Array {
        return free(this.entry(containerId, kind).doc.oplogVersion(), (version) => version.encode());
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
        return free(vector, (against) => this.against(entry, against));
    }

    /** The half of {@link reconcile} that has a version vector to work with. */
    private against(entry: Entry, vector: VersionVector): Uint8Array | undefined {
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
     * (ADR 0042 writes both to the tree document and queues neither) had no way back to the server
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
                entry.doc.free();
            }
            this.store.forget(key(containerId, one));
            for (const path of this.store.pathsUnder(logPrefix(containerId, one))) {
                this.store.forget(path);
            }
            this.store.forgetMeta(unsentKey(containerId, one));
        }
    }

    /**
     * How many documents are in memory. For the tests that hold {@link residentDocuments} to its
     * word, and worth having to hand when somebody next asks where the memory went.
     */
    resident(): number {
        return this.entries.size;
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
        return free(entry.doc.oplogVersion(), (before) => this.foldAgainst(entry, before, payload, local));
    }

    /** The half of {@link fold} that has the version the document was at before. */
    private foldAgainst(entry: Entry, before: VersionVector, payload: Uint8Array, local: boolean): boolean {
        const { containerId, kind } = entry;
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
            this.changed(containerId);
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
            // Moved to the end, which is what makes the first key the coldest. See {@link entries}.
            this.entries.delete(id);
            this.entries.set(id, existing);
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
        // After the insertion, never before: the document being asked for is the newest and so is
        // never the one dropped, whatever the cache does with the rest.
        this.evict();
        return entry;
    }

    /**
     * Drops the coldest documents until {@link residentDocuments} are left.
     *
     * One pass is enough because exactly one entry has just been added. Deleting from a `Map` while
     * iterating it is defined — the deleted keys are simply not visited — and nothing is added here,
     * so the pass terminates.
     */
    private evict(): void {
        for (const [id, entry] of this.entries) {
            if (this.entries.size <= residentDocuments) {
                return;
            }
            this.release(id, entry);
        }
    }

    /**
     * Writes one document down and drops it from memory.
     *
     * A cache drop and not a loss: everything that makes an entry is either in the store or derived
     * from it — the snapshot, the log of what has happened since, the sequence number read back off
     * the log's keys, the unsent mark in meta, and `pending`, which {@link entry} recomputes by
     * replaying that log. The document rebuilds byte-identical the next time it is asked for.
     *
     * **A document whose snapshot could not be written stays where it is.** While the log holds
     * updates no snapshot has folded in, {@link has} would answer for a document the store cannot
     * produce, and the projection would index a container as empty. Keeping it resident costs one
     * entry over the cap until the next pass tries again.
     */
    private release(id: string, entry: Entry): void {
        if (entry.unsaved > 0 && !this.save(entry)) {
            return;
        }
        clearTimeout(entry.savingAt);
        this.entries.delete(id);
        /*
         * Loro's documents are WebAssembly objects, and dropping the reference only queues the
         * allocation for a finalizer that may not run for a long time. Measured over four passes of
         * 3,000 documents through this process: holding them 354 → 672 MB and still climbing,
         * dropping them 353 → 385 MB, freeing them 258 → 273 MB. The WASM heap does not return
         * pages to the operating system either way, so this is about what the *next* document can
         * reuse rather than about the number in the activity monitor going down.
         */
        entry.doc.free();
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

    /** Writes the snapshot and clears the log it folds in. Answers whether the snapshot was written. */
    private save(entry: Entry): boolean {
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
            return false;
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
                if (free(probe.oplogVersion(), (version) => beyond(entry.doc, version))) {
                    // The snapshot is written; it simply does not carry everything, so the log stays.
                    return true;
                }
            } catch {
                return true;
            } finally {
                // The snapshot *was* written in every one of these paths, so this is only about the
                // probe itself, which is a whole second copy of the document held in the WASM heap
                // until a finalizer gets to it. See {@link release}.
                probe.free();
            }
            entry.pending = false;
        }
        // Only what the snapshot has certainly folded in — anything logged since is still the log's.
        for (const path of this.store.pathsUnder(logPrefix(entry.containerId, entry.kind))) {
            if (Number(path.slice(path.lastIndexOf(":") + 1)) < written) {
                this.store.forget(path);
            }
        }
        return true;
    }
}
