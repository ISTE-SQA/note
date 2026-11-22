import { decodeVersion, encodeBinaryFrame, encodeVersion, type DocKind } from "@note/protocol";
import type { LocalDocuments } from "../documents.js";
import type { Logger } from "../../logger.js";
import { docKey } from "./wire.js";

/**
 * What this peer watches on the server, and the subscribe exchange that keeps it current (ADR 0042):
 * subscribe with this peer's version vector, be told the server's, send the difference — and stop
 * asking for a document the server will not open.
 *
 * A module of its own because the set outlives every connection — it is what a reconnection
 * re-establishes — and because the refusal bookkeeping only makes sense next to it.
 */

/** What the subscriptions ask of the gateway. */
export interface SubscriptionLink {
    readonly documents: LocalDocuments;
    readonly log: Logger;
    /** Told when the server will not open a document for this account. */
    readonly onContainerGone?: ((containerId: string) => void) | undefined;
    /** Whether the socket to the server is welcomed. */
    ready(): boolean;
    /** Sends a frame to the server when it is welcomed; drops it otherwise. */
    toUpstream(data: string | Uint8Array, binary?: boolean): void;
}

/** The documents this peer keeps in step with the server, on this connection and every later one. */
export class UpstreamSubscriptions {
    /** What this process is subscribed to upstream, so a reconnect can re-establish exactly that. */
    private readonly upstreamSubscriptions = new Set<string>();
    /**
     * Subscribes sent upstream on this connection and not yet answered — so that a refusal can be
     * told apart from a refused *update*, which arrives as the same `syncError`. See
     * {@link refused}.
     */
    private readonly awaitingSubscribe = new Set<string>();

    constructor(private readonly link: SubscriptionLink) {}

    /** How many documents this peer watches. */
    get size(): number {
        return this.upstreamSubscriptions.size;
    }

    /** Watches a document from now on, subscribing at once when the socket is welcomed. */
    watch(containerId: string, kind: DocKind): void {
        const key = docKey(containerId, kind);
        if (this.upstreamSubscriptions.has(key)) {
            return;
        }
        this.upstreamSubscriptions.add(key);
        if (this.link.ready()) {
            this.sendSubscribe(containerId, kind);
        }
    }

    /** The connection went: no subscribe on it will be answered. */
    lost(): void {
        this.awaitingSubscribe.clear();
    }

    /**
     * On a welcome: every document holding unsent work joins the set, and the whole set is
     * subscribed again, each with its own version vector.
     */
    resubscribe(): void {
        /*
         * **Everything this machine has that the server may not**, before anything else.
         *
         * The set below is built by windows subscribing, so a process that has just started is
         * watching nothing at all — and a document holding a week of offline typing had no
         * reason to be offered to anybody. Worse for a tree document, which no window ever
         * subscribes to: a move or a deletion made with no server (ADR 0042 writes both there
         * and queues neither) had no path back across a restart.
         *
         * Subscribing is the whole of the fix. The server answers with its version vector and
         * `reconcile` sends the difference, which is the same exchange a reconnection already
         * is; and the mark is cleared the moment that difference turns out to be nothing.
         */
        for (const held of this.link.documents.unsent()) {
            this.upstreamSubscriptions.add(docKey(held.containerId, held.kind));
        }
        // Re-establish everything this process was watching, each with its own version vector.
        for (const key of [...this.upstreamSubscriptions]) {
            const [containerId = "", kind = "content"] = key.split("|") as [string, DocKind];
            this.sendSubscribe(containerId, kind);
        }
    }

    /** The server answered a subscribe: it is no longer waiting for a verdict. */
    answered(containerId: string, kind: DocKind): void {
        this.awaitingSubscribe.delete(docKey(containerId, kind));
    }

    /** A `subscribed` answer that carries the server's version vector, reconciled against this peer. */
    reconcile(containerId: string, kind: DocKind, version: string): void {
        const serverVersion = decodeVersion(version);
        if (serverVersion) {
            // The other half of the reconnect: whatever this peer has that the server does not,
            // in one export. This is where a week of offline edits goes back.
            const missing = this.link.documents.reconcile(containerId, kind, serverVersion);
            if (missing && missing.length > 0) {
                this.link.log.info({ containerId, bytes: missing.length }, "sending work done while disconnected");
                this.link.toUpstream(
                    encodeBinaryFrame({ channel: "sync", type: "update", containerId, kind }, missing),
                    true
                );
            }
        }
    }

    /**
     * **The server will not open this document for this account**, so this process stops asking.
     *
     * A window's subscribe is answered here, from the copy, and the upstream one is remembered for the
     * life of the process and re-sent on every reconnection. So a document the server refused —
     * `forbidden` for a container that is gone or not this account's, `not_found` — was refused once,
     * and from then on every window that opened it was told "subscribed" by this process, typed into
     * it, and had each update forwarded and answered `rejected: Subscribe before sending updates`.
     * The windows treat `rejected` as transient, so it went on for ever, and a document holding an
     * unsent edit was offered again at every launch (2026-11-06: a chat draft the server had deleted,
     * which kept its room's composer broken for good).
     *
     * Only the answer to a subscribe counts. An *update* can be refused `forbidden` too — a session
     * that may only read, a transcript nobody may rewrite — and the document is no less there for it.
     */
    refused(containerId: string, kind: DocKind, code: string | undefined): void {
        const key = docKey(containerId, kind);
        if (!this.awaitingSubscribe.delete(key) || (code !== "forbidden" && code !== "not_found")) {
            return;
        }
        this.upstreamSubscriptions.delete(key);
        this.link.log.info({ containerId, kind, code }, "the server will not open this document; letting go of it");
        this.link.onContainerGone?.(containerId);
    }

    private sendSubscribe(containerId: string, kind: DocKind): void {
        this.awaitingSubscribe.add(docKey(containerId, kind));
        this.link.toUpstream(
            JSON.stringify({
                channel: "sync",
                type: "subscribe",
                containerId,
                kind,
                // What this peer already has, so the server sends the difference rather than the lot.
                version: encodeVersion(this.link.documents.version(containerId, kind))
            })
        );
    }
}
