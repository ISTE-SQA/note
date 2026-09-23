import type { Notification } from "@note/protocol";
import type { Bus } from "./bus.js";
import type { ConnectionRegistry } from "./gateway.js";

/**
 * The `notify` channel (Note.md §9): everything the platform pushes to *one person* rather than to
 * the readers of a container.
 *
 * That is the whole reason this is not part of `SyncHub`. Every frame there is addressed by container
 * and filtered through the ACL before it is sent; a notification is already addressed to a user id
 * that `NotificationService` decided was allowed to receive it, so the delivery step must not run a
 * permission check of its own — there is nothing here to check. Keeping the two hubs apart is what
 * stops that difference from being a subtle special case inside a class full of ACL walks.
 */
const topics = {
    notification: "notify.new",
    read: "notify.read",
    cleared: "notify.cleared"
} as const;

export interface ReadEvent {
    userId: string;
    ids: string[];
    all: boolean;
    unreadCount: number;
    /** The rows were dismissed rather than read: see `notificationsReadEventSchema`. */
    removed?: boolean;
}

export class NotifyHub {
    private unsubscribeBus: (() => void) | undefined;

    constructor(
        private readonly registry: ConnectionRegistry,
        private readonly bus: Bus
    ) {}

    start(): void {
        this.unsubscribeBus ??= this.bus.subscribe((message) => {
            if (
                message.topic !== topics.notification &&
                message.topic !== topics.read &&
                message.topic !== topics.cleared
            ) {
                return;
            }
            // Published by another instance, where the recipient may well have a second tab open.
            const userId = message.header.userId;
            if (typeof userId === "string" && message.header.frame) {
                this.deliver(userId, message.header.frame);
            }
        });
    }

    stop(): void {
        this.unsubscribeBus?.();
        this.unsubscribeBus = undefined;
    }

    announce(delivery: { userId: string; notification: Notification; unreadCount: number }): void {
        const frame = {
            channel: "notify" as const,
            type: "notification" as const,
            notification: delivery.notification,
            unreadCount: delivery.unreadCount
        };
        this.deliver(delivery.userId, frame);
        this.bus.publish(topics.notification, { userId: delivery.userId, frame });
    }

    announceRead(event: ReadEvent): void {
        const frame = {
            channel: "notify" as const,
            type: "notificationsRead" as const,
            ids: event.ids,
            all: event.all,
            unreadCount: event.unreadCount,
            ...(event.removed === true && { removed: true })
        };
        this.deliver(event.userId, frame);
        this.bus.publish(topics.read, { userId: event.userId, frame });
    }

    /** Somebody emptied their centre. No ids: see `notificationsClearedEventSchema`. */
    announceCleared(userId: string): void {
        const frame = {
            channel: "notify" as const,
            type: "notificationsCleared" as const,
            unreadCount: 0
        };
        this.deliver(userId, frame);
        this.bus.publish(topics.cleared, { userId, frame });
    }

    private deliver(userId: string, frame: unknown): void {
        for (const connection of this.registry.forUser(userId)) {
            // A render session is scoped to one container and exists to photograph it; pushing a
            // person's notifications into that browser would put them in the exported PDF.
            if (connection.principal.scope) {
                continue;
            }
            connection.sendRaw(frame);
        }
    }
}
