import {
    decodeBinaryFrame,
    decodeVersion,
    encodeBinaryFrame,
    encodeVersion,
    serverWriteOrigin,
    type DocKind,
    type PermissionLevel,
    type PresenceFrame,
    type PresenceUpdate,
    type SyncSubscribe,
    type SyncUnsubscribe
} from "@note/protocol";
import type { AclService } from "../containers/acl.js";
import type { ContainerTypeRegistry } from "../containers/registry.js";
import type { ContainerChangeEvent } from "../containers/service.js";
import type { CrdtService } from "../crdt/service.js";
import { AppError } from "../http/errors.js";
import type { Logger } from "../logger.js";
import type { PluginChangeEvent } from "../plugins/registry.js";
import type { Bus, BusMessage } from "./bus.js";
import type { Connection, ConnectionRegistry } from "./gateway.js";

/**
 * The `sync` and `presence` channels. Subscribing is the only place a container's CRDT document is
 * exposed, so it is also the place the ACL guard runs — and it runs on every subscribe, not once per
 * connection, because a grant can be revoked while a socket is open.
 */

const topics = {
    update: "sync.update",
    presence: "presence.state",
    presenceLeft: "presence.left",
    container: "container.changed",
    document: "document.settled",
    plugin: "plugin.changed"
} as const;

/** The event name a plugin service asks for in `backend.events` to receive container changes. */
const containerChangedEvent = "container.changed";

/**
 * A subscription is to a **document**, and since ADR 0003 a container has more than one: its content
 * and, when it is a root, the containment tree the same grants govern. Everything the hub tracks
 * is therefore keyed by the pair, and the few things that are genuinely about the container rather
 * than about one of its documents — presence, and the ACL revalidation — say so by naming the kind
 * they mean or by projecting the keys back onto container ids.
 */
type DocKey = string;

const docKey = (containerId: string, kind: DocKind): DocKey => `${containerId}|${kind}`;
const containerOf = (key: DocKey): string => key.slice(0, key.lastIndexOf("|"));

/**
 * How long a retained presence state is worth handing to somebody who has just arrived (ADR 0075).
 *
 * A presence frame is published when a peer's cursor moves, so the last one may be old — and the
 * thing it must never do is show a cursor for somebody who has gone. `left` covers a clean departure
 * and the socket closing covers a crash on *this* instance; what this covers is the third case, an
 * instance that vanished with its connections, whose peers can be announced by nobody. Five minutes
 * is longer than a person is likely to sit still mid-edit and much shorter than a stale name is
 * tolerable.
 */
const presenceTtlMs = 5 * 60 * 1000;

/** And how many peers one container retains. A document nobody could read has no cursors worth keeping. */
const maxRetainedPeers = 50;

/**
 * The change kinds this server knows, as a guard over a value that arrived as JSON from another
 * instance. A rolling upgrade means the two processes need not be the same build, and a kind this one
 * has never heard of is not something it can decide a push for.
 */
const changeKinds = new Set(["created", "updated", "moved", "deleted", "restored", "aclChanged"]);

function isChangeKind(value: unknown): value is ContainerChangeEvent["change"] {
    return typeof value === "string" && changeKinds.has(value);
}

/** The `sync` and `presence` channels (see the file comment): subscriptions, updates and their fan-out. */
export class SyncHub {
    /** document → the connections on this instance watching it. */
    private readonly subscribers = new Map<DocKey, Set<Connection>>();
    /**
     * The last thing each peer said about itself, per container (ADR 0075).
     *
     * Presence was a pure relay: published to whoever was already subscribed, retained nowhere. So a
     * peer who had opened a document and stopped moving was **invisible** to anybody who arrived
     * afterwards — their cursor appeared the moment they next typed, and not before. Nobody notices
     * that in a test, because a test always moves.
     *
     * Kept in memory on purpose, and per instance: it is a fact about who is looking *now*, it is
     * worthless a minute after a restart, and putting it in Postgres would be a write per keystroke.
     * The bus is what makes it complete across instances — every instance retains every frame it
     * relays, whichever instance it came from.
     */
    private readonly presenceStates = new Map<string, Map<string, { frame: PresenceFrame; at: number }>>();
    private unsubscribeBus: (() => void) | undefined;
    private unsubscribeGap: (() => void) | undefined;
    private unsubscribeRepaired: (() => void) | undefined;
    private resyncTimer: ReturnType<typeof setTimeout> | undefined;
    /**
     * Called when another instance reports a registry change, so this one's caches (the container-type
     * map above all) drop what they were holding. Set by the app; the hub itself owns no caches.
     */
    onPluginChanged: (() => void) | undefined;
    /**
     * Called when **another instance** reports a container change, so this one pushes the row to its
     * own sockets (ADR 0103).
     *
     * The nudge below crosses the bus and the row did not, which was invisible while
     * `server_replicas` was 1 and would not have been at 2: the shell and the desktop copy are fed
     * by the row now, so a reader attached to the instance that did *not* make the change would
     * have gone on showing the old title until it reconnected — or, for the desktop, until the next
     * backfill pass hours later. Set by the app, for the same reason `onPluginChanged` is: the hub
     * knows what a change means and owns no way to answer with a container.
     */
    onContainerChanged: ((event: ContainerChangeEvent) => Promise<void> | void) | undefined;
    /**
     * Called when **another instance** reports that a document settled, so this one tells its own
     * readers (ADR 0135). A settle fires only on the instance that accepted the update, which is the
     * same gap {@link onContainerChanged} closes for rows.
     */
    onDocumentSettled: ((containerId: string, kind: DocKind) => Promise<void> | void) | undefined;

    constructor(
        private readonly registry: ConnectionRegistry,
        private readonly crdt: CrdtService,
        private readonly acl: AclService,
        /** For {@link ContainerTypeRegistry.serverAuthored}: which documents a user may not write. */
        private readonly types: ContainerTypeRegistry,
        private readonly bus: Bus,
        private readonly log: Logger
    ) {}

    start(): void {
        this.unsubscribeGap ??= this.bus.onGap((gap) => {
            void this.resyncResident();
            // Everything else that crossed the bus — rows, nudges, notifications, agent frames — has no
            // log to re-read here, and every client catches up after a reconnect (ADR 0135 §6).
            const asked = this.registry.resyncAll(gap.since);
            this.log.info({ sockets: asked, since: gap.since }, "asked sockets to catch up after a bus gap");
        });
        this.unsubscribeRepaired ??= this.crdt.onRepaired((containerId, kind, payload, everywhere) => {
            this.fanOutUpdate(containerId, kind, payload, this.bus.instanceId, undefined);
            if (everywhere) {
                // A write that reached the log but was relayed to nobody (`CrdtService.applyUpdate`):
                // the other instances lack it as well as this one's subscribers.
                this.bus.publish(topics.update, { containerId, kind, origin: this.bus.instanceId }, payload);
            }
        });
        this.unsubscribeBus ??= this.bus.subscribe((message) => this.onBusMessage(message));
    }

    /** One message from another instance, by topic. Registry changes are the only ones without a container. */
    private onBusMessage(message: BusMessage): void {
        // Registry changes carry no container, so they are handled before the guard below.
        if (message.topic === topics.plugin) {
            this.onPluginChanged?.();
            this.broadcast(message.header);
            return;
        }

        const containerId = message.header.containerId;
        if (typeof containerId !== "string") {
            return;
        }
        switch (message.topic) {
            case topics.update: {
                if (!message.payload) {
                    return;
                }
                // Another instance accepted this update. Fold it into our copy if we hold one,
                // then pass it to our own subscribers. Anything but `tree` is the content
                // document: a header is somebody else's string, so it is read rather than
                // trusted, and content is the answer that cannot corrupt a tree by mistake.
                const kind: DocKind = message.header.kind === "tree" ? "tree" : "content";
                void this.crdt.absorb(containerId, kind, message.payload);
                this.fanOutUpdate(containerId, kind, message.payload, String(message.header.origin ?? ""), undefined);
                return;
            }
            case topics.document: {
                const kind: DocKind = message.header.kind === "tree" ? "tree" : "content";
                void Promise.resolve(this.onDocumentSettled?.(containerId, kind)).catch((error: unknown) => {
                    this.log.error({ err: error, containerId }, "failed to announce a settled document from the bus");
                });
                return;
            }
            case topics.presence:
            case topics.presenceLeft: {
                // Retained here as well as on the instance it came from, so that whichever
                // instance a new subscriber lands on can hand them the whole room (ADR 0075).
                this.retainPresence(message.header as PresenceFrame);
                this.relayJson(containerId, message.header, undefined);
                return;
            }
            case topics.container:
                this.relayContainerChange(containerId, message.header);
                return;
            default:
                return;
        }
    }

    /**
     * A container change from another instance: the row pushed, then the nudge, and the same
     * revocation a local change makes.
     */
    private relayContainerChange(containerId: string, header: Record<string, unknown>): void {
        // Arrived from another instance; re-run the same visibility filter locally.
        const parentId = header.parentId;
        const subject = header.change === "created" && typeof parentId === "string" ? parentId : containerId;
        // The row itself, on the same terms — and in the same order — as the instance
        // that made the change sends it locally: the row first, the nudge behind it
        // (ADR 0103). A plugin re-reads its copy when it is nudged, so a nudge that
        // arrives first is a plugin reading the state the change replaced.
        //
        // Started here rather than inside the fan-out below, so the event still reaches
        // the push synchronously — `sync-hub.test.ts` says so, and a hop would put the
        // row behind whatever else the microtask queue is holding.
        //
        // `change` is narrowed rather than cast: it arrives as JSON from another process,
        // and an unrecognised one is a message from a newer instance that this one should
        // ignore rather than push a row for. There is then no row to wait for, and the
        // nudge goes out on its own.
        const row = isChangeKind(header.change)
            ? this.onContainerChanged?.({
                  containerId,
                  parentId: typeof parentId === "string" ? parentId : null,
                  change: header.change
              })
            : undefined;
        void (async () => {
            try {
                await row;
            } catch (error) {
                // A push that failed still leaves the nudge worth sending — the same
                // reasoning as the local half in `http/app.ts`.
                this.log.error({ err: error, containerId }, "failed to push a container row from the bus");
            }
            await this.sendToPermitted(
                subject,
                header,
                header.change === "deleted" && typeof parentId === "string" ? parentId : null
            );
            await this.sendToServices(containerId, header);
        })().catch((error: unknown) => {
            this.log.error({ err: error, containerId }, "failed to relay a container change");
        });
        // And the same revocation. A grant revoked on one instance has to close the
        // subscriptions held by every other one, or the guard is only as good as which
        // process the revoked reader's socket happens to be attached to.
        if (header.change === "aclChanged" || header.change === "moved") {
            void this.revalidateSubtree(containerId);
        }
    }

    stop(): void {
        this.unsubscribeBus?.();
        this.unsubscribeBus = undefined;
        this.unsubscribeGap?.();
        this.unsubscribeGap = undefined;
        this.unsubscribeRepaired?.();
        this.unsubscribeRepaired = undefined;
        clearTimeout(this.resyncTimer);
        this.resyncTimer = undefined;
        this.subscribers.clear();
    }

    // --- client messages -----------------------------------------------------------------------------

    async subscribe(connection: Connection, message: SyncSubscribe): Promise<void> {
        // The render token's narrowing on the socket (ADR 0006). The HTTP side of the same rule lives
        // in the auth plugin; this is the other half, because subscribing is the only way a document
        // leaves the server and a credential minted to photograph one container must not reach a
        // second one. As on the HTTP side it narrows and does not permit: the ACL guard below still
        // decides whether this user may read even their own scoped container.
        const scope = connection.principal.scope;
        if (scope && scope.containerId !== message.containerId) {
            refuseSubscribe(connection, message, "forbidden", "This session is scoped to a single container");
            return;
        }

        let permission: Awaited<ReturnType<AclService["resolve"]>>;
        try {
            permission = await this.acl.resolve(connection.principal.userId, message.containerId);
        } catch (error) {
            // The database did not answer, which is not a verdict. A subscribe nobody answers leaves
            // the client waiting for ever with its edits held back, so it is told, and retries.
            this.log.error({ err: error, containerId: message.containerId }, "failed to resolve a subscribe");
            refuseSubscribe(connection, message, "internal", "Could not load this container");
            return;
        }
        if (!permission) {
            refuseSubscribe(connection, message, "forbidden", "No access to this container");
            return;
        }

        const from = message.version ? decodeVersion(message.version) : undefined;
        // Registered before the export, not after: an update relayed while the export is being taken
        // must reach this socket, because the export may not hold it (`exportForSubscriber`). Frames
        // that arrive before the snapshot are imported like any other, and anything in both is
        // imported twice, which Loro ignores.
        const subscription = docKey(message.containerId, message.kind);
        const wasSubscribed = connection.subscriptions.has(subscription);
        this.add(subscription, connection);
        let payload: Uint8Array;
        let version: Uint8Array;
        try {
            ({ payload, version } = await this.crdt.exportForSubscriber(message.containerId, message.kind, from));
        } catch (error) {
            if (!wasSubscribed) {
                this.remove(subscription, connection);
            }
            this.log.error({ err: error, containerId: message.containerId }, "failed to load a document");
            refuseSubscribe(connection, message, "internal", "Could not load this container");
            return;
        }

        connection.subscriptions.add(subscription);
        sendSubscribed(connection, message, permission, payload, version);

        // Who else is here (ADR 0075). After `subscribed`, so a client that keys its peer list by
        // subscription has one to put them in.
        if (message.kind === "content") {
            this.sendPresenceSnapshot(message.containerId, connection);
        }
    }

    unsubscribe(connection: Connection, message: SyncUnsubscribe): void {
        this.remove(docKey(message.containerId, message.kind), connection);
        connection.subscriptions.delete(docKey(message.containerId, message.kind));
        connection.send({
            channel: "sync",
            type: "unsubscribed",
            containerId: message.containerId,
            kind: message.kind,
            reason: "client"
        });
        if (message.kind === "content") {
            this.announcePresenceLeft(message.containerId, connection);
        }
    }

    /** A CRDT update arriving as a binary frame. */
    async update(connection: Connection, data: Uint8Array): Promise<void> {
        const frame = decodeBinaryFrame(data);
        if (!frame || frame.header.type !== "update") {
            connection.send({
                channel: "system",
                type: "error",
                code: "bad_frame",
                message: "Unrecognised binary frame"
            });
            return;
        }

        const containerId = frame.header.containerId;
        const kind = frame.header.kind;
        if (refuseSocketWrite(connection, containerId, kind)) {
            return;
        }

        let serverAuthored: boolean;
        try {
            serverAuthored = kind === "content" && (await this.types.serverAuthored(containerId));
        } catch (error) {
            this.rejectUpdate(connection, containerId, kind, error);
            return;
        }
        if (serverAuthored) {
            // A transcript is a record of what was said, and since it became an ordinary content
            // document `edit` on the container would otherwise be a licence to rewrite it — on a
            // *shared* chat, somebody else's questions included. The platform writes this document
            // through `CrdtService.mutate`, which does not come through here.
            sendSyncError(
                connection,
                containerId,
                kind,
                "rejected",
                "This container's content is written by the platform"
            );
            return;
        }

        try {
            await this.acl.require(connection.principal.userId, containerId, "edit");
        } catch (error) {
            this.refuseEdit(connection, containerId, kind, error);
            return;
        }

        try {
            // The signed-in person is the writer a watched change is attributed to: turning a workflow
            // on here is what makes its triggered runs act as them (ADR 0112).
            const { clientId, principal } = connection;
            const applied = await this.crdt.applyUpdate(containerId, kind, frame.payload, clientId, principal.userId);
            this.fanOutUpdate(containerId, kind, applied.payload, this.bus.instanceId, connection);
            this.bus.publish(topics.update, { containerId, kind, origin: connection.clientId }, applied.payload);
        } catch (error) {
            this.rejectUpdate(connection, containerId, kind, error);
        }
    }

    /** Answers an update whose `edit` check threw: a verdict is `forbidden`/`not_found`, anything else `rejected`. */
    private refuseEdit(connection: Connection, containerId: string, kind: DocKind, error: unknown): void {
        if (!(error instanceof AppError)) {
            // Not a verdict on the person — the database did not answer.
            this.rejectUpdate(connection, containerId, kind, error);
            return;
        }
        sendSyncError(
            connection,
            containerId,
            kind,
            error instanceof AppError && error.code === "not_found" ? "not_found" : "forbidden",
            "You may not edit this container"
        );
    }

    /**
     * Tells a client its update was not taken. It always gets an answer: the client advances what it
     * has sent the moment it sends, so an update dropped in silence is one it never offers again, and
     * `rejected` is what makes it re-subscribe and reconcile (`DocumentStore`, chaos harness
     * `db-down`). An update that failed before reaching the document used to be logged by the
     * gateway and answered with nothing.
     */
    private rejectUpdate(connection: Connection, containerId: string, kind: DocKind, error: unknown): void {
        this.log.error({ err: error, containerId }, "rejected a CRDT update");
        sendSyncError(connection, containerId, kind, "rejected", "This update could not be applied");
    }

    /**
     * After the bus may have dropped messages: every resident document is brought up to what the
     * database holds, and whatever that added goes to its subscribers here. See
     * {@link CrdtService.resync} and `Bus.onGap`.
     *
     * Retried until every document has made it, from 1 s doubling to 30 s: the fault that cut the bus
     * may well have cut the database too, and a resync that fails is the one thing that will not
     * come round again by itself (chaos harness, `nemesis`: the bus came back while the database was
     * still down, and that instance served a stale replica until it was restarted).
     */
    private async resyncResident(delayMs = 1_000): Promise<void> {
        clearTimeout(this.resyncTimer);
        this.resyncTimer = undefined;
        const documents = this.crdt.resident();
        let repaired = 0;
        let failed = 0;
        for (const { containerId, kind } of documents) {
            try {
                const delta = await this.crdt.resync(containerId, kind);
                if (delta) {
                    repaired += 1;
                    this.fanOutUpdate(containerId, kind, delta, this.bus.instanceId, undefined);
                }
            } catch (error) {
                failed += 1;
                this.log.error({ err: error, containerId }, "failed to resync a document after a bus gap");
            }
        }
        this.log.info({ resident: documents.length, repaired, failed }, "resynced resident documents after a bus gap");
        if (failed > 0 && this.unsubscribeGap) {
            this.resyncTimer = setTimeout(() => void this.resyncResident(Math.min(delayMs * 2, 30_000)), delayMs);
            this.resyncTimer.unref?.();
        }
    }

    presence(connection: Connection, message: PresenceUpdate): void {
        // Presence is about the container people are looking at, which is its content document; there
        // is no cursor in a containment tree.
        if (!connection.subscriptions.has(docKey(message.containerId, "content"))) {
            return;
        }
        const frame = {
            channel: "presence" as const,
            type: "state" as const,
            containerId: message.containerId,
            clientId: connection.clientId,
            userId: connection.principal.userId,
            displayName: connection.displayName,
            state: message.state
        };
        this.retainPresence(frame);
        this.relayJson(message.containerId, frame, connection);
        this.bus.publish(topics.presence, frame);
    }

    /**
     * Remembers what a peer last said, or forgets them when they leave (ADR 0075).
     *
     * Bounded by {@link maxRetainedPeers}: past that the oldest goes, which is the one a snapshot
     * would have been most likely to drop as stale anyway.
     */
    private retainPresence(frame: PresenceFrame): void {
        if (typeof frame?.containerId !== "string" || typeof frame.clientId !== "string") {
            return;
        }
        const peers = this.presenceStates.get(frame.containerId);
        if (frame.type === "left") {
            peers?.delete(frame.clientId);
            if (peers && peers.size === 0) {
                this.presenceStates.delete(frame.containerId);
            }
            return;
        }
        const room = peers ?? new Map<string, { frame: PresenceFrame; at: number }>();
        room.set(frame.clientId, { frame, at: Date.now() });
        if (room.size > maxRetainedPeers) {
            const oldest = [...room].sort((left, right) => left[1].at - right[1].at)[0];
            if (oldest) {
                room.delete(oldest[0]);
            }
        }
        this.presenceStates.set(frame.containerId, room);
    }

    /**
     * Everybody already in this document, sent to the one connection that has just arrived
     * (ADR 0075).
     *
     * Only to them: the room already knows about itself. Anything older than {@link presenceTtlMs} is
     * dropped rather than sent — and dropped from the map while we are here, which is the whole of the
     * cleanup this needs.
     */
    private sendPresenceSnapshot(containerId: string, connection: Connection): void {
        const peers = this.presenceStates.get(containerId);
        if (!peers) {
            return;
        }
        const now = Date.now();
        for (const [clientId, entry] of [...peers]) {
            if (now - entry.at > presenceTtlMs) {
                peers.delete(clientId);
                continue;
            }
            if (clientId === connection.clientId) {
                continue;
            }
            connection.sendRaw(entry.frame);
        }
        if (peers.size === 0) {
            this.presenceStates.delete(containerId);
        }
    }

    /** Called when a socket closes, so the other editors' cursor lists do not fill with ghosts. */
    detach(connection: Connection): void {
        for (const key of connection.subscriptions) {
            this.remove(key, connection);
            if (key.endsWith("|content")) {
                this.announcePresenceLeft(containerOf(key), connection);
            }
        }
        connection.subscriptions.clear();
    }

    /**
     * Structural changes (create/rename/move/delete/ACL) are pushed on the `system` channel so the
     * sidebar reflects them without polling. An ACL change additionally forces every subscriber to
     * re-check: whoever just lost access has their subscription closed here.
     */
    async announceContainerChange(event: ContainerChangeEvent): Promise<void> {
        const frame = {
            channel: "system" as const,
            type: "containerChanged" as const,
            containerId: event.containerId,
            parentId: event.parentId,
            change: event.change
        };

        // Only tell users who can actually see it. Broadcasting to everyone and letting clients
        // ignore what they do not recognise would be cheaper, but it hands out the ids of containers
        // the recipient has no access to — a small disclosure, and an avoidable one.
        //
        // For a creation the subject is the parent: the child is what the recipient is being told
        // about, and its permission is inherited from there anyway.
        await this.sendToPermitted(
            event.change === "created" ? (event.parentId ?? event.containerId) : event.containerId,
            frame,
            event.change === "deleted" ? event.parentId : null
        );
        // Services are filtered by the container's own type, never by the parent's: a service owns
        // types, not places in the tree.
        await this.sendToServices(event.containerId, frame);
        this.bus.publish(topics.container, frame);

        // Deletion is deliberately absent: the trash belongs to whoever could read what is in it, so
        // nobody's permission changed. A grant change and a move both do change it, and both change it
        // for the whole subtree — see {@link revalidateSubtree}.
        if (event.change === "aclChanged" || event.change === "moved") {
            await this.revalidateSubtree(event.containerId);
        }
    }

    /** Tells the other instances that a document settled here. See {@link onDocumentSettled}. */
    publishDocumentSettled(containerId: string, kind: DocKind): void {
        this.bus.publish(topics.document, { containerId, kind });
    }

    /**
     * Sends a frame to every connection whose user can read `containerId`. One ACL resolution per
     * distinct user, not per socket, because a person with four tabs open should cost one walk.
     *
     * `orParent` is asked when the container itself resolves for nobody — a **hard delete**: a link,
     * a section whose heading was typed away, a purge, a re-imported room. The row is gone, so its
     * own ACL walk finds nothing and the nudge used to reach nobody at all, leaving every open view
     * showing what no longer existed until it reloaded (2026-12-14). Whoever may read the parent is
     * who could have seen it; the same rule a creation is announced by.
     */
    private async sendToPermitted(containerId: string, frame: unknown, orParent: string | null = null): Promise<void> {
        const byUser = new Map<string, boolean>();
        for (const connection of this.registry.all()) {
            const userId = connection.principal.userId;
            let visible = byUser.get(userId);
            if (visible === undefined) {
                visible = Boolean(await this.acl.resolve(userId, containerId));
                if (!visible && orParent) {
                    visible = Boolean(await this.acl.resolve(userId, orParent));
                }
                byUser.set(userId, visible);
            }
            if (visible) {
                connection.sendRaw(frame);
            }
        }
    }

    /**
     * The service fan-out. Deliberately a separate path from {@link sendToPermitted}: a service
     * has no user and must never be run through a per-user ACL walk. It gets a frame only if its
     * manifest asked for the event *and* {@link AclService.resolveService} says the container's type
     * is one it owns.
     */
    private async sendToServices(containerId: string, frame: unknown): Promise<void> {
        const services = this.registry.services();
        if (services.length === 0) {
            return;
        }
        // One resolution per plugin, not per socket: a service with four workers connected costs one
        // lookup, exactly as a user with four tabs does.
        const byPlugin = new Map<string, boolean>();
        for (const connection of services) {
            if (!connection.service.events.includes(containerChangedEvent)) {
                continue;
            }
            let visible = byPlugin.get(connection.service.pluginId);
            if (visible === undefined) {
                visible = Boolean(await this.acl.resolveService(connection.service, containerId));
                byPlugin.set(connection.service.pluginId, visible);
            }
            if (visible) {
                connection.sendRaw(frame);
            }
        }
    }

    /**
     * A registry change goes to every signed-in user: the shell has to reload the
     * affected plugin and the service worker has to drop its asset cache, and neither is a secret.
     */
    async announcePluginChange(event: PluginChangeEvent): Promise<void> {
        const frame = {
            channel: "system" as const,
            type: "pluginChanged" as const,
            pluginId: event.pluginId,
            change: event.change,
            registryVersion: event.registryVersion
        };
        this.broadcast(frame);
        this.bus.publish(topics.plugin, frame);
    }

    private broadcast(frame: unknown): void {
        for (const connection of this.registry.all()) {
            connection.sendRaw(frame);
        }
    }

    /**
     * Re-runs the guard for every open subscription the change could have touched — the container
     * itself **and everything beneath it**.
     *
     * The subtree is the whole point. Permission is inherited, so the usual way to lose access to a
     * document is to lose a grant on a folder three levels above it; revalidating only the container
     * the change landed on left those subscriptions open, and a subscription is a live feed of the
     * document's edits. Writes were never affected — `update` re-runs the guard on every frame — so
     * what stayed open was a reader, indefinitely, for as long as the tab was.
     *
     * Asked about the subscriptions this instance actually holds rather than about the subtree, which
     * is why {@link AclService.subtreeMembers} walks upward. An instance with nothing open does no
     * work at all.
     */
    private async revalidateSubtree(containerId: string): Promise<void> {
        const open = [...new Set([...this.subscribers.keys()].map(containerOf))];
        if (open.length === 0) {
            return;
        }
        const affected = await this.acl.subtreeMembers(containerId, open);
        for (const id of affected) {
            await this.revalidate(id);
        }
    }

    private async revalidate(containerId: string): Promise<void> {
        // Every document of that container, because losing access loses all of them at once.
        for (const kind of ["content", "tree"] as const) {
            const key = docKey(containerId, kind);
            for (const connection of [...(this.subscribers.get(key) ?? [])]) {
                const permission = await this.acl.resolve(connection.principal.userId, containerId);
                if (!permission) {
                    this.remove(key, connection);
                    connection.subscriptions.delete(key);
                    connection.send({ channel: "sync", type: "unsubscribed", containerId, kind, reason: "forbidden" });
                }
            }
        }
    }

    // --- internals ---------------------------------------------------------------------------------

    private add(key: DocKey, connection: Connection): void {
        let set = this.subscribers.get(key);
        if (!set) {
            set = new Set();
            this.subscribers.set(key, set);
        }
        set.add(connection);
    }

    private remove(key: DocKey, connection: Connection): void {
        const set = this.subscribers.get(key);
        if (!set) {
            return;
        }
        set.delete(connection);
        if (set.size === 0) {
            this.subscribers.delete(key);
        }
    }

    /**
     * A change the **server itself** made to a document (`CrdtService.mutate`) on its way to everyone
     * watching it — the agent writing a summary into a document is the first caller.
     *
     * It takes the same two steps a client update does: the local subscribers, then the bus for the
     * other instances. The `origin` is this instance rather than a client id, which is what stops a
     * browser from mistaking the bytes for its own echo and skipping them.
     *
     * `assistantFor` names the person whose assistant wrote it, when one did, and is how a window
     * knows it may take this edit back with Ctrl-Z (ADR 0084). It is the only thing the server does
     * for undo and it is a label on a frame: nothing is stored, nothing is remembered between calls,
     * and a window that never asks is unaffected.
     */
    publishServerUpdate(containerId: string, kind: DocKind, payload: Uint8Array, assistantFor?: string): void {
        const origin = serverWriteOrigin(this.bus.instanceId, assistantFor);
        this.fanOutUpdate(containerId, kind, payload, origin, undefined);
        this.bus.publish(topics.update, { containerId, kind, origin }, payload);
    }

    private fanOutUpdate(
        containerId: string,
        kind: DocKind,
        payload: Uint8Array,
        origin: string,
        exclude: Connection | undefined
    ): void {
        const frame = encodeBinaryFrame({ channel: "sync", type: "update", containerId, kind, origin }, payload);
        for (const connection of this.subscribers.get(docKey(containerId, kind)) ?? []) {
            if (connection === exclude) {
                // The sender already has these bytes: it produced them.
                continue;
            }
            connection.sendBinary(frame);
        }
    }

    private relayJson(containerId: string, frame: unknown, exclude: Connection | undefined): void {
        for (const connection of this.subscribers.get(docKey(containerId, "content")) ?? []) {
            if (connection === exclude) {
                continue;
            }
            connection.sendRaw(frame);
        }
    }

    private announcePresenceLeft(containerId: string, connection: Connection): void {
        const frame = {
            channel: "presence" as const,
            type: "left" as const,
            containerId,
            clientId: connection.clientId
        };
        this.retainPresence(frame);
        this.relayJson(containerId, frame, connection);
        this.bus.publish(topics.presenceLeft, frame);
    }
}

/** The `syncError` a subscribe is answered with when it gets no snapshot. */
function refuseSubscribe(
    connection: Connection,
    message: SyncSubscribe,
    code: "forbidden" | "internal",
    text: string
): void {
    sendSyncError(connection, message.containerId, message.kind, code, text);
}

/**
 * The refusals a write needs no lookup for: a read-only session, or a document this connection is not
 * subscribed to. Sends the `syncError` and returns true when one applies.
 */
function refuseSocketWrite(connection: Connection, containerId: string, kind: DocKind): boolean {
    if (connection.principal.scope) {
        // A render token is read-only, and the HTTP half of that rule ("nothing but GET") does
        // not reach here: a binary frame on an open socket is a write that never passes through
        // the auth plugin. Without this line the one credential in the system that executes
        // untrusted plugin code would be the one credential that can edit a document with it.
        sendSyncError(connection, containerId, kind, "forbidden", "This session may only read");
        return true;
    }
    if (!connection.subscriptions.has(docKey(containerId, kind))) {
        // Writing to something you are not subscribed to is always a client bug, and letting it
        // through would skip the permission check that subscribe performed.
        sendSyncError(connection, containerId, kind, "rejected", "Subscribe before sending updates");
        return true;
    }
    return false;
}

/** Answers an accepted subscribe: the snapshot as a binary frame, then `subscribed` with the permission. */
function sendSubscribed(
    connection: Connection,
    message: SyncSubscribe,
    permission: PermissionLevel,
    payload: Uint8Array,
    version: Uint8Array
): void {
    // The initial payload rides a binary frame like every other one, so the client has a single
    // code path for "apply these bytes".
    connection.sendBinary(
        encodeBinaryFrame(
            {
                channel: "sync",
                type: "snapshot",
                containerId: message.containerId,
                kind: message.kind,
                version: encodeVersion(version)
            },
            payload
        )
    );
    connection.send({
        channel: "sync",
        type: "subscribed",
        containerId: message.containerId,
        kind: message.kind,
        permission,
        version: encodeVersion(version)
    });
}

/** The codes a `syncError` carries (`syncErrorSchema`). */
type SyncErrorCode = "forbidden" | "not_found" | "rejected" | "internal";

/** Sends one `syncError` about a document to this connection. */
function sendSyncError(
    connection: Connection,
    containerId: string,
    kind: DocKind,
    code: SyncErrorCode,
    text: string
): void {
    connection.send({ channel: "sync", type: "syncError", containerId, kind, code, message: text });
}
