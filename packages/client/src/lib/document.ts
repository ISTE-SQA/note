import { connection, type ConnectionState } from "@/lib/connection";
import { logger } from "@/lib/logger";
import { currentUser } from "@/state/auth";
import { asIncoming } from "@note/editor-document/undo";
import type { DocumentHandle, PresenceHandle, PresencePeer } from "@note/plugin-api";
import {
    assistantWriteFor,
    decodeVersion,
    encodeBinaryFrame,
    encodeVersion,
    type BinaryFrame,
    type ClientMessage,
    type ServerMessage
} from "@note/protocol";
import { LoroDoc, VersionVector } from "loro-crdt";
import { ref, watch, type Ref } from "vue";

/**
 * The client's half of the CRDT layer (Note.md §3.2, ADR 0001). The server has been a full Loro peer
 * since Milestone 1; this is the transport and the lifecycle in front of it, and nothing more — it
 * knows what a document *is* only well enough to ship its bytes.
 *
 * Three things shape the design:
 *
 * - **Documents are shared, not copied.** A container rendered as a full tab and as an embed on the
 *   same page is two plugin instances over one document. Two `LoroDoc`s for one container would be
 *   two peers in the same tab, each echoing the other through the server: convergent, but it doubles
 *   the traffic and makes undo and presence nonsense. So `open` is reference-counted and the last
 *   release is what unsubscribes.
 * - **Only local commits are shipped.** `subscribeLocalUpdates` fires for changes this peer made and
 *   never for an `import`, which is the whole echo-suppression story; the `origin` on a relayed frame
 *   is a second line of defence for updates that came back around through another server instance.
 * - **The server's version vector is the source of truth for what it is missing.** Every subscribe is
 *   answered with one, and reconciling against it — rather than replaying a queue we kept — is what
 *   makes a reconnect after an offline edit correct without any bookkeeping that can drift.
 *
 * This module enforces no permissions. The ACL guard on `subscribe` is the authority (CLAUDE.md §4.2);
 * a `forbidden` answer is surfaced, not second-guessed.
 */

/** Debounce for local updates. Long enough to coalesce a burst of keystrokes into one frame. */
const flushDelayMs = 5;
/** …and a ceiling on that debounce, so continuous typing still reaches the server promptly. */
const maxFlushDelayMs = 50;
/** Presence is last-write-wins, so throttling it drops intermediate states rather than delaying them. */
const presenceThrottleMs = 50;
/**
 * How long a document stays open after the last holder lets go of it.
 *
 * **Because a view being rebuilt is not a document being closed.** Splitting a pane, dragging a tab
 * to another column and opening the assistant beside a document all tear the view down and put an
 * identical one up in the same breath — and without this, that released the document, threw the
 * `LoroDoc` away, and asked the server for a fresh snapshot of something this tab already had. The
 * undo history went with it, because a Loro `UndoManager` belongs to the document: everything typed
 * before the layout moved became unreachable by Ctrl-Z (ADR 0084).
 *
 * Short enough that a tab really closed is unsubscribed while somebody is still looking at the thing
 * that replaced it, and long enough for a remount, which is immediate.
 */
const holdAfterReleaseMs = 5_000;
/** The wait before re-subscribing after the server could not take an update or load a document. */
const retryFloorMs = 1_000;
const retryCeilingMs = 30_000;

export type DocumentStatus = "opening" | "open" | "forbidden" | "deleted";

/** Thrown into {@link DocumentHandle.ready} when the server refuses or withdraws a subscription. */
export class DocumentAccessError extends Error {
    constructor(
        readonly containerId: string,
        readonly code: "forbidden" | "deleted" | "not_found",
        message: string
    ) {
        super(message);
        this.name = "DocumentAccessError";
    }
}

/**
 * One holder's claim on a document. `release` is idempotent per lease, so a plugin that both calls it
 * and lets the shell's dispose hook call it cannot drive the reference count negative.
 */
export interface DocumentLease {
    readonly handle: DocumentHandle;
    /** Shared with every other lease on the same container; the shell reads it to explain a dead tab. */
    readonly status: Ref<DocumentStatus>;
    release(): void;
}

/**
 * What {@link DocumentStore} needs from the socket. Narrower than {@link connection} on purpose: it is
 * the seam the unit tests drive, and it keeps this module from reaching into reconnect internals.
 */
export interface DocumentTransport {
    readonly clientId: string;
    readonly state: Ref<ConnectionState>;
    on(listener: (message: ServerMessage) => void): () => void;
    onBinary(listener: (frame: BinaryFrame) => void): () => void;
    send(message: ClientMessage): void;
    sendBinary(frame: Uint8Array<ArrayBuffer>): void;
}

interface Entry {
    containerId: string;
    doc: LoroDoc;
    refs: number;
    handle: DocumentHandle;
    status: Ref<DocumentStatus>;
    settle: { resolve: () => void; reject: (error: Error) => void; done: boolean };
    /** A subscribe is on the wire or established — the guard against subscribing twice to one doc. */
    requested: boolean;
    /** True between a `subscribed` frame and the next disconnection or unsubscribe. */
    subscribed: boolean;
    /** True once the server has answered a subscribe at least once — see {@link DocumentStore.open}. */
    synced: boolean;
    /** Everything at or below this has been handed to the server. */
    sent: VersionVector;
    /** There may be local ops beyond {@link sent} that no flush has managed to ship yet. */
    dirty: boolean;
    flushTimer: ReturnType<typeof setTimeout> | undefined;
    /** A re-subscribe after a `rejected` or `internal`, waiting out {@link Entry.retryDelay}. */
    retryTimer: ReturnType<typeof setTimeout> | undefined;
    /** How long the next such wait is; doubles up to a ceiling, back to the floor on `subscribed`. */
    retryDelay: number;
    /** Counting down to {@link DocumentStore.close}, or absent while somebody holds this. */
    closing: ReturnType<typeof setTimeout> | undefined;
    /** Wall clock by which a pending flush must happen regardless of further keystrokes. */
    flushDeadline: number | undefined;
    stopLocalUpdates: () => void;
    remoteListeners: Set<() => void>;
    peers: Ref<PresencePeer[]>;
    presenceState: Record<string, unknown> | undefined;
    presenceTimer: ReturnType<typeof setTimeout> | undefined;
    presenceSentAt: number;
}

/** The `syncError` frame a document's subscription can be answered with. */
type SyncErrorFrame = Extract<ServerMessage, { channel: "sync"; type: "syncError" }>;

/** A peer's presence in one document. */
type PresenceStateFrame = Extract<ServerMessage, { channel: "presence"; type: "state" }>;

/** A document's `ready` promise and the hooks that settle it; a rejection nobody awaits is not reported. */
function readySettlement(): { settle: Entry["settle"]; ready: Promise<void> } {
    const settle: Entry["settle"] = { resolve: () => {}, reject: () => {}, done: false };
    const ready = new Promise<void>((resolve, reject) => {
        settle.resolve = resolve;
        settle.reject = reject;
    });
    // A plugin is free to ignore `ready` and watch the document instead. Marking the rejection as
    // handled here keeps that from turning a revoked grant into an unhandled rejection in the
    // console; a plugin's own `.catch` still sees it.
    void ready.catch(() => undefined);
    return { settle, ready };
}

/**
 * The window's documents, one shared `LoroDoc` per container, opened by reference count over one
 * transport. See the module comment for the three rules it follows; {@link documents} is the instance.
 */
export class DocumentStore {
    private readonly entries = new Map<string, Entry>();

    constructor(private readonly transport: DocumentTransport) {
        transport.on((message) => this.receive(message));
        transport.onBinary((frame) => this.receiveBinary(frame));

        // The container store re-fetches the visible tree on reconnect for the same reason: every
        // frame sent while the socket was down was missed, and the server has forgotten we were here.
        // Synchronous, because a binary frame can arrive in the same task as the state change and
        // must not find the store still believing it is disconnected.
        watch(
            transport.state,
            (state, previous) => {
                if (state !== "open") {
                    for (const entry of this.entries.values()) {
                        entry.requested = false;
                        entry.subscribed = false;
                        // Peers live on the server's connection table; every one of them is a ghost now.
                        entry.peers.value = [];
                    }
                    return;
                }
                if (previous === "open") {
                    return;
                }
                for (const entry of this.entries.values()) {
                    this.sendSubscribe(entry);
                }
            },
            { flush: "sync" }
        );
    }

    /**
     * Opens a container's document, joining an existing one if it is already open. The first open of a
     * container subscribes without a version vector — there is nothing to resume from — while a
     * re-subscribe presents the vector of what this tab already holds, so the server sends a delta
     * instead of a fresh snapshot.
     */
    open(containerId: string): DocumentLease {
        const entry = this.entries.get(containerId) ?? this.create(containerId);
        if (entry.closing !== undefined) {
            // A view rebuilt rather than a document reopened: this is the same `LoroDoc`, the same
            // subscription and the same undo history, and nothing had to be fetched to say so.
            clearTimeout(entry.closing);
            entry.closing = undefined;
        }
        entry.refs += 1;
        this.sendSubscribe(entry);

        let released = false;
        return {
            handle: entry.handle,
            status: entry.status,
            release: () => {
                if (released) {
                    return;
                }
                released = true;
                this.release(entry);
            }
        };
    }

    /** How many documents are open. Exported for tests and for a future diagnostics panel. */
    get openCount(): number {
        return this.entries.size;
    }

    // --- lifecycle ----------------------------------------------------------------------------------

    private create(containerId: string): Entry {
        const doc = new LoroDoc();
        const status = ref<DocumentStatus>("opening");
        const peers = ref<PresencePeer[]>([]);

        const { settle, ready } = readySettlement();

        const presence: PresenceHandle = {
            publish: (state) => this.publishPresence(entry, state),
            peers
        };

        const handle: DocumentHandle = {
            containerId,
            doc,
            ready,
            onRemoteUpdate: (listener) => {
                entry.remoteListeners.add(listener);
                return () => entry.remoteListeners.delete(listener);
            },
            presence
        };

        const entry: Entry = {
            containerId,
            doc,
            refs: 0,
            handle,
            status,
            settle,
            requested: false,
            subscribed: false,
            synced: false,
            sent: doc.oplogVersion(),
            dirty: false,
            flushTimer: undefined,
            retryTimer: undefined,
            retryDelay: retryFloorMs,
            closing: undefined,
            flushDeadline: undefined,
            stopLocalUpdates: () => {},
            remoteListeners: new Set(),
            peers,
            presenceState: undefined,
            presenceTimer: undefined,
            presenceSentAt: 0
        };

        // The one place local and remote are told apart: this fires for commits made by this peer and
        // never for an `import`, so nothing that arrived from the server can be sent back out.
        entry.stopLocalUpdates = doc.subscribeLocalUpdates(() => {
            entry.dirty = true;
            this.scheduleFlush(entry);
        });

        this.entries.set(containerId, entry);
        return entry;
    }

    private release(entry: Entry): void {
        entry.refs -= 1;
        if (entry.refs > 0) {
            return;
        }
        if (entry.dirty) {
            // The last keystrokes before a tab closes are still the user's work. If the socket is
            // down there is nowhere to put them and the document is about to be forgotten — an
            // offline edit only survives a close if something reconnects first.
            this.flush(entry);
        }
        // Not yet: see {@link holdAfterReleaseMs}. Everything below stays true of a document nobody
        // is holding, and a view that comes back within the hold takes it over as it stands.
        entry.closing = setTimeout(() => this.close(entry), holdAfterReleaseMs);
    }

    /** The document really is finished with: nothing is holding it and nothing came back for it. */
    private close(entry: Entry): void {
        entry.closing = undefined;
        if (entry.refs > 0) {
            return;
        }
        entry.stopLocalUpdates();
        clearTimeout(entry.flushTimer);
        clearTimeout(entry.retryTimer);
        clearTimeout(entry.presenceTimer);
        entry.remoteListeners.clear();
        this.entries.delete(entry.containerId);
        if (entry.subscribed) {
            this.transport.send({
                channel: "sync",
                type: "unsubscribe",
                containerId: entry.containerId,
                kind: "content"
            });
        }
    }

    private sendSubscribe(entry: Entry): void {
        if (entry.requested) {
            // A second holder joins an existing subscription rather than opening its own: the server
            // would answer with another snapshot and the two would race to be applied.
            return;
        }
        if (this.transport.state.value !== "open") {
            // The reconnect watcher subscribes everything the moment the socket comes back, so there
            // is nothing to queue here — a queued subscribe would only arrive twice.
            return;
        }
        entry.requested = true;
        const version = entry.synced ? encodeVersion(entry.doc.oplogVersion().encode()) : undefined;
        this.transport.send(
            version === undefined
                ? { channel: "sync", type: "subscribe", containerId: entry.containerId, kind: "content" }
                : { channel: "sync", type: "subscribe", containerId: entry.containerId, kind: "content", version }
        );
    }

    // --- sending ------------------------------------------------------------------------------------

    private retrySubscribe(entry: Entry): void {
        entry.requested = false;
        entry.subscribed = false;
        if (entry.retryTimer !== undefined) {
            return;
        }
        const delay = entry.retryDelay * (0.5 + Math.random() / 2);
        entry.retryDelay = Math.min(entry.retryDelay * 2, retryCeilingMs);
        entry.retryTimer = setTimeout(() => {
            entry.retryTimer = undefined;
            this.sendSubscribe(entry);
        }, delay);
    }

    private scheduleFlush(entry: Entry): void {
        const now = Date.now();
        const deadline = (entry.flushDeadline ??= now + maxFlushDelayMs);
        clearTimeout(entry.flushTimer);
        // Every keystroke pushes the debounce out, but never past the deadline the first one set.
        const delay = Math.max(0, Math.min(flushDelayMs, deadline - now));
        entry.flushTimer = setTimeout(() => this.flush(entry), delay);
    }

    /**
     * Ships everything local that the server has not seen, as one update. Batching by version vector
     * rather than by concatenating the payloads `subscribeLocalUpdates` handed us is what makes a burst
     * of keystrokes one frame instead of one frame each — Loro's update encoding does not concatenate.
     */
    private flush(entry: Entry): void {
        if (!entry.subscribed || this.transport.state.value !== "open") {
            // `dirty` stays set: the reconcile that follows the next `subscribed` frame computes what
            // to send from the server's own version vector, which covers everything missed here. The
            // deadline is dropped with it, so further keystrokes debounce from scratch instead of
            // each arriving already overdue.
            clearTimeout(entry.flushTimer);
            entry.flushTimer = undefined;
            entry.flushDeadline = undefined;
            return;
        }

        // `export` commits first, which re-enters the local-update listener and schedules another
        // flush — hence clearing the timer *after* it rather than before.
        const payload = entry.doc.export({ mode: "update", from: entry.sent });
        const changed = beyond(entry.doc, entry.sent);
        entry.sent = entry.doc.oplogVersion();
        entry.dirty = false;
        clearTimeout(entry.flushTimer);
        entry.flushTimer = undefined;
        entry.flushDeadline = undefined;

        if (changed) {
            this.transport.sendBinary(
                encodeBinaryFrame(
                    { channel: "sync", type: "update", containerId: entry.containerId, kind: "content" },
                    payload
                )
            );
        }
    }

    private publishPresence(entry: Entry, state: Record<string, unknown>): void {
        entry.presenceState = state;
        if (entry.presenceTimer !== undefined) {
            // A newer state has overwritten the pending one; the timer already scheduled sends it.
            return;
        }
        const wait = Math.max(0, entry.presenceSentAt + presenceThrottleMs - Date.now());
        if (wait === 0) {
            this.sendPresence(entry);
            return;
        }
        entry.presenceTimer = setTimeout(() => {
            entry.presenceTimer = undefined;
            this.sendPresence(entry);
        }, wait);
    }

    private sendPresence(entry: Entry): void {
        const state = entry.presenceState;
        if (!state || !entry.subscribed || this.transport.state.value !== "open") {
            // Presence is ephemeral by definition; a state nobody could be told about is not worth
            // holding on to, and the next cursor move replaces it anyway.
            return;
        }
        entry.presenceSentAt = Date.now();
        entry.presenceState = undefined;
        this.transport.send({ channel: "presence", type: "awareness", containerId: entry.containerId, state });
    }

    // --- receiving ----------------------------------------------------------------------------------

    private receive(message: ServerMessage): void {
        if (message.channel !== "sync" && message.channel !== "presence") {
            return;
        }
        // Not every frame on these two channels is about one document: `containers` carries a batch
        // of rows and belongs to `state/containers.ts` (ADR 0103). This used to read `containerId`
        // off whatever arrived, which was sound only for as long as the union had nothing else in it.
        if (!("containerId" in message)) {
            return;
        }
        const entry = this.entries.get(message.containerId);
        if (!entry) {
            return;
        }

        switch (message.type) {
            case "subscribed":
                entry.retryDelay = retryFloorMs;
                entry.subscribed = true;
                entry.synced = true;
                entry.status.value = "open";
                // The room is re-announced immediately afterwards (ADR 0075), so what is held now is
                // a list from before whatever gap this subscribe is closing: a peer who left while
                // the socket was down would otherwise keep a cursor here for ever.
                entry.peers.value = [];
                this.reconcile(entry, message.version);
                this.resolve(entry);
                return;
            case "unsubscribed":
                entry.requested = false;
                entry.subscribed = false;
                entry.peers.value = [];
                if (message.reason === "forbidden" || message.reason === "deleted") {
                    this.kill(entry, message.reason, "Access to this document was withdrawn");
                }
                return;
            case "syncError":
                this.syncFailed(entry, message);
                return;
            case "state":
                this.peerState(entry, message);
                return;
            case "left":
                entry.peers.value = entry.peers.value.filter((peer) => peer.clientId !== message.clientId);
                return;
            default:
                return;
        }
    }

    /** A `syncError`: a refusal ends the document, anything else is asked again (see below). */
    private syncFailed(entry: Entry, message: SyncErrorFrame): void {
        if (message.code === "forbidden" || message.code === "not_found") {
            entry.requested = false;
            entry.subscribed = false;
            this.kill(entry, message.code === "forbidden" ? "forbidden" : "deleted", message.message);
            return;
        }
        // `rejected` and `internal` are transient — the server could not reach its database — but
        // they are not repaired by waiting. A flush ships from `sent`, which moved past the
        // rejected ops the moment they went out, so the next flush does not carry them; and a
        // failed subscribe is simply never answered. Asking again is the repair: `subscribed`
        // carries the server's version vector and `reconcile` sends whatever it lacks. Found by
        // the chaos harness (`db-down`), where the edits a tab made while the server
        // could not write reached nobody until the tab was reloaded.
        logger.warn(`sync error on ${message.containerId}: ${message.code}`, message.message);
        this.retrySubscribe(entry);
    }

    /** A peer's presence: replaces what the document held for that client; this tab's own echo is ignored. */
    private peerState(entry: Entry, message: PresenceStateFrame): void {
        if (message.clientId === this.transport.clientId) {
            return;
        }
        const peer: PresencePeer = {
            clientId: message.clientId,
            userId: message.userId,
            displayName: message.displayName,
            state: message.state
        };
        const others = entry.peers.value.filter((existing) => existing.clientId !== peer.clientId);
        entry.peers.value = [...others, peer];
    }

    private receiveBinary(frame: BinaryFrame): void {
        if (frame.header.type === "blob") {
            // A file, on its way to a desktop app's offline copy (ADR 0103). A browser tab never asks
            // for one and is never sent one; if it arrives anyway there is nothing here that wants it.
            return;
        }
        if (frame.header.kind !== "content") {
            // The containment tree's document rides the same socket (ADR 0003) and is not this
            // store's business: the desktop app's local peer is what subscribes to it, and in the
            // browser nothing does yet.
            return;
        }
        const entry = this.entries.get(frame.header.containerId);
        if (!entry) {
            return;
        }
        if (frame.header.type === "update" && frame.header.origin === this.transport.clientId) {
            // Our own bytes, relayed back through a second server instance. Importing them would be a
            // no-op, but the version-vector bookkeeping below would then credit the server with ops it
            // has not necessarily seen from every other peer.
            return;
        }

        // Flushing before the import keeps `sent` honest: after this the document's oplog contains
        // remote ops, and `sent` has to advance past them or the next flush would ship them back.
        if (entry.dirty) {
            this.flush(entry);
        }
        try {
            this.applying(frame, () => entry.doc.import(frame.payload));
        } catch (error) {
            logger.warn(`could not apply a CRDT update for ${entry.containerId}`, error);
            return;
        }
        entry.sent = entry.doc.oplogVersion();

        if (frame.header.type === "snapshot") {
            entry.synced = true;
        }
        this.notify(entry);
    }

    /**
     * Applies the bytes, saying what they are while they land — **the assistant's, or nothing**.
     *
     * An editor may let you take back an edit the assistant wrote into a document you have open
     * (ADR 0084), and the provenance can only come from here: Loro raises an imported change with an
     * empty origin and no argument to `import` would fill one in, so the frame that carried the bytes
     * is the only thing that knows. `asIncoming` holds the answer for exactly as long as the import
     * runs, which is when the editors bound to this document are drawing it.
     *
     * **Only this window's own person's assistant.** Another person's assistant working in a document
     * we share is somebody else's edit and arrives here as one, which is the same rule that keeps
     * Ctrl-Z off a colleague's typing.
     */
    private applying(frame: BinaryFrame, apply: () => void): void {
        const origin = frame.header.type === "update" ? frame.header.origin : undefined;
        const assistantFor = assistantWriteFor(origin);
        if (assistantFor !== undefined && assistantFor === currentUser.value?.id) {
            asIncoming("assistant", apply);
            return;
        }
        apply();
    }

    /**
     * Hands the server everything this tab holds that its version vector does not cover. On a first
     * open that is nothing; after a reconnect it is every edit made while the socket was down, which
     * is why no outbound queue is kept anywhere.
     */
    private reconcile(entry: Entry, serverVersion: string): void {
        const decoded = decodeVersion(serverVersion);
        let from: VersionVector | undefined;
        try {
            from = decoded ? VersionVector.decode(decoded) : undefined;
        } catch {
            from = undefined;
        }
        if (!from) {
            // Without a usable vector the safe move is to say nothing: the server already sent us its
            // state, and the next local edit ships from `sent` as usual.
            logger.warn(`unusable version vector from the server for ${entry.containerId}`);
            entry.sent = entry.doc.oplogVersion();
            return;
        }

        const payload = entry.doc.export({ mode: "update", from });
        const missing = beyond(entry.doc, from);
        entry.sent = entry.doc.oplogVersion();
        entry.dirty = false;
        if (missing) {
            this.transport.sendBinary(
                encodeBinaryFrame(
                    { channel: "sync", type: "update", containerId: entry.containerId, kind: "content" },
                    payload
                )
            );
        }
    }

    private notify(entry: Entry): void {
        for (const listener of [...entry.remoteListeners]) {
            try {
                listener();
            } catch (error) {
                logger.warn(`a document listener for ${entry.containerId} threw`, error);
            }
        }
    }

    private resolve(entry: Entry): void {
        if (!entry.settle.done) {
            entry.settle.done = true;
            entry.settle.resolve();
        }
    }

    /**
     * The document is gone as far as this tab is concerned. `ready` rejects if it never resolved, and
     * `status` carries the reason either way — a handle that resolved an hour ago and has just been
     * revoked cannot be un-resolved, so the shell reads the status rather than the promise.
     */
    private kill(entry: Entry, status: "forbidden" | "deleted", message: string): void {
        entry.status.value = status;
        entry.peers.value = [];
        const code = status === "deleted" ? "deleted" : "forbidden";
        if (!entry.settle.done) {
            entry.settle.done = true;
            entry.settle.reject(new DocumentAccessError(entry.containerId, code, message));
        }
    }
}

/** Whether the document holds anything the given vector does not. */
function beyond(doc: LoroDoc, base: VersionVector): boolean {
    const ordering = doc.oplogVersion().compare(base);
    // `undefined` means the two are concurrent, which still means we hold ops the base does not.
    return ordering === undefined || ordering > 0;
}

/** The store the shell uses. One per tab, over the one socket. */
export const documents = new DocumentStore(connection);
