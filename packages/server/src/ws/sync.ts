import {
    decodeBinaryFrame,
    decodeVersion,
    encodeBinaryFrame,
    encodeVersion,
    type PresenceUpdate,
    type SyncSubscribe,
    type SyncUnsubscribe
} from "@note/protocol";
import type { AclService } from "../containers/acl.js";
import type { ContainerChangeEvent } from "../containers/service.js";
import type { CrdtService } from "../crdt/service.js";
import { AppError } from "../http/errors.js";
import type { Logger } from "../logger.js";
import type { Bus } from "./bus.js";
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
    container: "container.changed"
} as const;

export class SyncHub {
    /** containerId → the connections on this instance watching it. */
    private readonly subscribers = new Map<string, Set<Connection>>();
    private unsubscribeBus: (() => void) | undefined;

    constructor(
        private readonly registry: ConnectionRegistry,
        private readonly crdt: CrdtService,
        private readonly acl: AclService,
        private readonly bus: Bus,
        private readonly log: Logger
    ) {}

    start(): void {
        this.unsubscribeBus ??= this.bus.subscribe((message) => {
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
                    // then pass it to our own subscribers.
                    void this.crdt.absorb(containerId, "content", message.payload);
                    this.fanOutUpdate(containerId, message.payload, String(message.header.origin ?? ""), undefined);
                    return;
                }
                case topics.presence:
                case topics.presenceLeft: {
                    this.relayJson(containerId, message.header, undefined);
                    return;
                }
                case topics.container: {
                    this.relayJson(containerId, message.header, undefined);
                    return;
                }
                default:
                    return;
            }
        });
    }

    stop(): void {
        this.unsubscribeBus?.();
        this.unsubscribeBus = undefined;
        this.subscribers.clear();
    }

    // --- client messages -----------------------------------------------------------------------------

    async subscribe(connection: Connection, message: SyncSubscribe): Promise<void> {
        const permission = await this.acl.resolve(connection.principal.userId, message.containerId);
        if (!permission) {
            connection.send({
                channel: "sync",
                type: "syncError",
                containerId: message.containerId,
                code: "forbidden",
                message: "No access to this container"
            });
            return;
        }

        const from = message.version ? decodeVersion(message.version) : undefined;
        let payload: Uint8Array;
        let version: Uint8Array;
        try {
            payload = await this.crdt.exportFrom(message.containerId, "content", from);
            version = await this.crdt.version(message.containerId, "content");
        } catch (error) {
            this.log.error({ err: error, containerId: message.containerId }, "failed to load a document");
            connection.send({
                channel: "sync",
                type: "syncError",
                containerId: message.containerId,
                code: "internal",
                message: "Could not load this container"
            });
            return;
        }

        this.add(message.containerId, connection);
        connection.subscriptions.add(message.containerId);

        // The initial payload rides a binary frame like every other one, so the client has a single
        // code path for "apply these bytes".
        connection.sendBinary(
            encodeBinaryFrame(
                {
                    channel: "sync",
                    type: "snapshot",
                    containerId: message.containerId,
                    version: encodeVersion(version)
                },
                payload
            )
        );
        connection.send({
            channel: "sync",
            type: "subscribed",
            containerId: message.containerId,
            permission,
            version: encodeVersion(version)
        });
    }

    unsubscribe(connection: Connection, message: SyncUnsubscribe): void {
        this.remove(message.containerId, connection);
        connection.subscriptions.delete(message.containerId);
        connection.send({ channel: "sync", type: "unsubscribed", containerId: message.containerId, reason: "client" });
        this.announcePresenceLeft(message.containerId, connection);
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
        if (!connection.subscriptions.has(containerId)) {
            // Writing to something you are not subscribed to is always a client bug, and letting it
            // through would skip the permission check that subscribe performed.
            connection.send({
                channel: "sync",
                type: "syncError",
                containerId,
                code: "rejected",
                message: "Subscribe before sending updates"
            });
            return;
        }

        try {
            await this.acl.require(connection.principal.userId, containerId, "edit");
        } catch (error) {
            connection.send({
                channel: "sync",
                type: "syncError",
                containerId,
                code: error instanceof AppError && error.code === "not_found" ? "not_found" : "forbidden",
                message: "You may not edit this container"
            });
            return;
        }

        try {
            const applied = await this.crdt.applyUpdate(containerId, "content", frame.payload, connection.clientId);
            this.fanOutUpdate(containerId, applied.payload, this.bus.instanceId, connection);
            this.bus.publish(topics.update, { containerId, origin: connection.clientId }, applied.payload);
        } catch (error) {
            this.log.error({ err: error, containerId }, "rejected a CRDT update");
            connection.send({
                channel: "sync",
                type: "syncError",
                containerId,
                code: "rejected",
                message: "This update could not be applied"
            });
        }
    }

    presence(connection: Connection, message: PresenceUpdate): void {
        if (!connection.subscriptions.has(message.containerId)) {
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
        this.relayJson(message.containerId, frame, connection);
        this.bus.publish(topics.presence, frame);
    }

    /** Called when a socket closes, so the other editors' cursor lists do not fill with ghosts. */
    detach(connection: Connection): void {
        for (const containerId of connection.subscriptions) {
            this.remove(containerId, connection);
            this.announcePresenceLeft(containerId, connection);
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

        // Everyone who can see the parent needs to know a child appeared; the cheapest correct
        // approximation is to tell every connected user and let the client ignore what it cannot see.
        for (const connection of this.registry.all()) {
            connection.send(frame);
        }
        this.bus.publish(topics.container, frame);

        if (event.change === "aclChanged" || event.change === "deleted") {
            await this.revalidate(event.containerId, event.change === "deleted" ? "deleted" : "forbidden");
        }
    }

    private async revalidate(containerId: string, reason: "forbidden" | "deleted"): Promise<void> {
        for (const connection of [...(this.subscribers.get(containerId) ?? [])]) {
            if (reason === "deleted") {
                continue;
            }
            const permission = await this.acl.resolve(connection.principal.userId, containerId);
            if (!permission) {
                this.remove(containerId, connection);
                connection.subscriptions.delete(containerId);
                connection.send({ channel: "sync", type: "unsubscribed", containerId, reason: "forbidden" });
            }
        }
    }

    // --- internals ---------------------------------------------------------------------------------

    private add(containerId: string, connection: Connection): void {
        let set = this.subscribers.get(containerId);
        if (!set) {
            set = new Set();
            this.subscribers.set(containerId, set);
        }
        set.add(connection);
    }

    private remove(containerId: string, connection: Connection): void {
        const set = this.subscribers.get(containerId);
        if (!set) {
            return;
        }
        set.delete(connection);
        if (set.size === 0) {
            this.subscribers.delete(containerId);
        }
    }

    private fanOutUpdate(
        containerId: string,
        payload: Uint8Array,
        origin: string,
        exclude: Connection | undefined
    ): void {
        const frame = encodeBinaryFrame({ channel: "sync", type: "update", containerId, origin }, payload);
        for (const connection of this.subscribers.get(containerId) ?? []) {
            if (connection === exclude) {
                // The sender already has these bytes: it produced them.
                continue;
            }
            connection.sendBinary(frame);
        }
    }

    private relayJson(containerId: string, frame: unknown, exclude: Connection | undefined): void {
        for (const connection of this.subscribers.get(containerId) ?? []) {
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
        this.relayJson(containerId, frame, connection);
        this.bus.publish(topics.presenceLeft, frame);
    }
}
