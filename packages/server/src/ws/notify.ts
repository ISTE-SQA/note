import type {
    BlobSafety,
    BlobSafetyChanged,
    LaunchRead,
    Notification,
    NotificationMute,
    NotificationMutesChangedEvent,
    ReadChanged,
    UserChanged
} from "@note/protocol";
import type { Bus } from "./bus.js";
import type { ConnectionRegistry } from "./gateway.js";

/**
 * The `notify` channel: everything the platform pushes to *one person* rather than to
 * the readers of a container.
 *
 * That is the whole reason this is not part of `SyncHub`. Every frame there is addressed by container
 * and filtered through the ACL before it is sent; a notification is already addressed to a user id
 * that `NotificationService` decided was allowed to receive it, so the delivery step must not run a
 * permission check of its own — there is nothing here to check. Keeping the two hubs apart is what
 * stops that difference from being a subtle special case inside a class full of ACL walks.
 *
 * One frame is addressed by a file instead: `blobSafetyChanged` goes to whoever may read a container
 * holding it (2026-12-14). Who that is, is not decided here either — {@link BlobReaders} asks the
 * guard, and the hub only delivers what it answers.
 */
const topics = {
    notification: "notify.new",
    read: "notify.read",
    cleared: "notify.cleared",
    readChanged: "notify.readChanged",
    userChanged: "notify.userChanged",
    mutesChanged: "notify.mutesChanged",
    blobSafetyChanged: "notify.blobSafetyChanged"
} as const;

const topicNames: ReadonlySet<string> = new Set(Object.values(topics));

/**
 * A file's safety change, for the readers each instance has connected (2026-12-14). Not one of
 * {@link topics}: those name their recipient, and this one is resolved where it lands, because only
 * the instance holding a socket knows that its person is connected at all.
 */
const blobReadersTopic = "notify.blobSafetyReaders";

/**
 * Who, among the people connected to this instance, may read a file through some container that
 * holds it. `BlobService.readersAmong`, which asks the ACL guard; never throws.
 */
export interface BlobReaders {
    readersAmong(blobId: string, userIds: readonly string[]): Promise<Set<string>>;
}

/**
 * How long a launch read may keep moving before its readers are told (ADR 0135).
 *
 * A saved workspace is written on a debounce while somebody drags a splitter — the route allows 600 a
 * minute for exactly that — and every one of those writes would otherwise be a frame to every window
 * this person has open, and a re-read from each. Trailing, so the frame goes out once the dragging
 * stops and says the state it stopped in.
 */
const readChangedAfterMs = 1000;

export interface ReadEvent {
    userId: string;
    ids: string[];
    all: boolean;
    unreadCount: number;
    /** The rows were dismissed rather than read: see `notificationsReadEventSchema`. */
    removed?: boolean;
}

/** Delivers notification frames to every socket of their user, across instances. */
export class NotifyHub {
    private unsubscribeBus: (() => void) | undefined;
    /** One timer per person and read, so a burst of writes is one frame. See {@link readChangedAfterMs}. */
    private readonly pendingReads = new Map<string, NodeJS.Timeout>();

    constructor(
        private readonly registry: ConnectionRegistry,
        private readonly bus: Bus,
        /** Without it a file's safety change reaches only the person who made it. */
        private readonly blobReaders?: BlobReaders
    ) {}

    start(): void {
        this.unsubscribeBus ??= this.bus.subscribe((message) => {
            if (message.topic === blobReadersTopic) {
                this.blobReadersFromBus(message.header);
                return;
            }
            if (!topicNames.has(message.topic)) {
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
        for (const timer of this.pendingReads.values()) {
            clearTimeout(timer);
        }
        this.pendingReads.clear();
    }

    /**
     * One of this person's launch reads has a new answer (ADR 0135): every window they have open,
     * on every instance, is told to ask it again — once, after the burst that moved it.
     *
     * Coalesced on the instance that took the write, which is the instance that sees every write of
     * the burst; the bus carries the one frame that results.
     */
    readChanged(userId: string, read: LaunchRead): void {
        const frame: ReadChanged = { channel: "notify", type: "readChanged", read };
        this.afterBurst(userId, read, topics.readChanged, frame);
    }

    /**
     * This person's account changed — settings or profile: every window they have open, on every
     * instance, reads it again. Coalesced like {@link readChanged}, on the same timers, because a
     * settings panel writes as somebody types.
     */
    userChanged(userId: string): void {
        const frame: UserChanged = { channel: "notify", type: "userChanged" };
        this.afterBurst(userId, "account", topics.userChanged, frame);
    }

    /**
     * This person's mute rules are now `mutes`: every window they have open, on every instance, shows
     * them (2026-12-14). Coalesced like {@link readChanged}, the frame carrying the set the last write
     * of the burst left — the settings dialog writes a switch at a time.
     */
    mutesChanged(userId: string, mutes: NotificationMute[]): void {
        const frame: NotificationMutesChangedEvent = { channel: "notify", type: "notificationMutesChanged", mutes };
        this.afterBurst(userId, "mutes", topics.mutesChanged, frame);
    }

    /**
     * Somebody vouched for a blob's bytes, or took it back: their windows and devices, and those of
     * everybody who may read a container holding the file, tell their plugins `blob.safetyChanged`
     * (2026-12-14). At once: it is one click, not a burst.
     *
     * `actorId` is told unconditionally, as before — they could edit the container they changed it
     * through — and absent when a service changed it. Everybody else is told only if the guard lets
     * them read one of the file's homes, which each instance asks about the people connected to it.
     */
    blobSafetyChanged(actorId: string | undefined, blobId: string, safety: BlobSafety): void {
        const frame: BlobSafetyChanged = { channel: "notify", type: "blobSafetyChanged", blobId, safety };
        if (actorId) {
            this.deliver(actorId, frame);
            this.bus.publish(topics.blobSafetyChanged, { userId: actorId, frame });
        }
        void this.toBlobReaders(frame, actorId);
        this.bus.publish(blobReadersTopic, { frame, ...(actorId && { exceptUserId: actorId }) });
    }

    /** Another instance's {@link blobSafetyChanged}, for the readers connected here. */
    private blobReadersFromBus(header: Record<string, unknown>): void {
        const frame = header.frame as Partial<BlobSafetyChanged> | undefined;
        const except = header.exceptUserId;
        if (typeof frame?.blobId !== "string" || typeof frame.safety !== "string") {
            return;
        }
        void this.toBlobReaders(frame as BlobSafetyChanged, typeof except === "string" ? except : undefined);
    }

    /**
     * Sends the frame to every person connected here, bar `except`, whom {@link BlobReaders} says may
     * read a container holding the file. No query at all when nobody else is connected.
     */
    private async toBlobReaders(frame: BlobSafetyChanged, except: string | undefined): Promise<void> {
        if (!this.blobReaders) {
            return;
        }
        const candidates = new Set<string>();
        for (const connection of this.registry.all()) {
            const userId = connection.principal.userId;
            if (!connection.principal.scope && userId !== except) {
                candidates.add(userId);
            }
        }
        if (candidates.size === 0) {
            return;
        }
        for (const userId of await this.blobReaders.readersAmong(frame.blobId, [...candidates])) {
            this.deliver(userId, frame);
        }
    }

    /**
     * Sends `frame` to this person's sockets here and on every instance once the burst of writes
     * named `what` has stopped for {@link readChangedAfterMs}; a later call in the burst replaces it.
     */
    private afterBurst(userId: string, what: string, topic: string, frame: unknown): void {
        const key = `${userId}|${what}`;
        clearTimeout(this.pendingReads.get(key));
        const timer = setTimeout(() => {
            this.pendingReads.delete(key);
            this.deliver(userId, frame);
            this.bus.publish(topic, { userId, frame });
        }, readChangedAfterMs);
        timer.unref?.();
        this.pendingReads.set(key, timer);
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
