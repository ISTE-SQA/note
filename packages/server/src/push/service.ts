import type {
    Notification,
    PushDevice,
    PushDeviceRegisterRequest,
    PushMessage,
    PushRegistration
} from "@note/protocol";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import { uuidv7 } from "uuidv7";
import type { SecretBox } from "../crypto/secretbox.js";
import type { Database } from "../db/index.js";
import { pushDevices, pushKeys, users, type PushDeviceRow } from "../db/schema.js";
import { notFound } from "../http/errors.js";
import type { Logger } from "../logger.js";
import type { Jobs } from "../jobs/queue.js";
import type { NotificationDelivery, NotificationService } from "../shell/notifications.js";
import { bodyLimit, seal } from "./envelope.js";
import { liveFamily } from "./families.js";
import type { PushTransport } from "./fcm.js";

/**
 * How long a push waits for its notification to be read on a device in use before it rings a phone.
 * The same wait as the shell's (`notification-attention.ts`, `GRACE_MS`).
 */
export const PUSH_GRACE_MS = 3000;

/** A notification as a push carries it: short, because an FCM message is at most 4 KB. */
function messageFor(notification: Notification, unreadCount: number): PushMessage {
    const body = notification.body ?? undefined;
    return {
        type: "notification",
        id: notification.id,
        title: notification.title.slice(0, 200),
        ...(body && { body: body.length > bodyLimit ? `${body.slice(0, bodyLimit - 1)}…` : body }),
        kind: notification.kind,
        containerId: notification.containerId,
        createdAt: notification.createdAt,
        unreadCount
    };
}

/**
 * Pushed notifications (ADR 0211): which devices an account has, the key its pushes are sealed with,
 * and the fan-out from the notification service to Google.
 *
 * The notification service does not know this exists. It already tells the socket hub about every
 * emission, read and clear through three callbacks; `app.ts` tells this too, and nothing here can
 * delay or fail an emission — a push is sent after the row is stored and the socket told, and a
 * failure is a log line.
 */
export class PushService {
    constructor(
        private readonly db: Database,
        private readonly box: SecretBox,
        private readonly transport: PushTransport | undefined,
        private readonly log: Logger,
        /**
         * Where a push waits out {@link PUSH_GRACE_MS}, and how to tell whether it still has anything
         * to say when it is done waiting. Without it a push goes at once, which is what tests of the
         * envelope and the fan-out want.
         */
        private readonly held?: {
            jobs: Jobs;
            notifications: Pick<NotificationService, "unreadOne" | "unreadCount">;
        }
    ) {
        this.held?.jobs.register("push.notify", ({ userId, notificationId }) =>
            this.pushIfUnread(userId, notificationId)
        );
    }

    /** Whether anything will be sent. A server with no FCM credentials still takes registrations. */
    get delivering(): boolean {
        return this.transport !== undefined;
    }

    /**
     * Registers this installation for the account, on the session family of the access token that
     * asked: the row is deleted when that family is revoked, and not pushed to once it is no longer
     * live (`families.ts`, M8). Answers with the account's key.
     */
    async register(userId: string, familyId: string, request: PushDeviceRegisterRequest): Promise<PushRegistration> {
        const key = await this.keyFor(userId);
        const now = new Date();
        // By token: the same installation registering again — every launch does — is the same row,
        // and one that has signed in as somebody else, or again as the same person, is moved to that
        // session rather than duplicated.
        const [row] = await this.db
            .insert(pushDevices)
            .values({
                id: uuidv7(),
                userId,
                familyId,
                platform: request.platform,
                token: request.token,
                label: request.label ?? ""
            })
            .onConflictDoUpdate({
                target: pushDevices.token,
                set: {
                    userId,
                    familyId,
                    platform: request.platform,
                    ...(request.label !== undefined && { label: request.label }),
                    lastSeenAt: now
                }
            })
            .returning();
        return {
            device: toDto(row!),
            key: { id: key.id, secret: key.secret.toString("base64") },
            delivering: this.delivering
        };
    }

    async list(userId: string): Promise<PushDevice[]> {
        const rows = await this.db.select().from(pushDevices).where(eq(pushDevices.userId, userId));
        return rows.map(toDto);
    }

    async remove(userId: string, id: string): Promise<void> {
        const deleted = await this.db
            .delete(pushDevices)
            .where(and(eq(pushDevices.id, id), eq(pushDevices.userId, userId)))
            .returning({ id: pushDevices.id });
        if (deleted.length === 0) {
            throw notFound("No such device");
        }
    }

    // --- the fan-out ------------------------------------------------------------------------------

    /**
     * A notification for this person's phones — **after {@link PUSH_GRACE_MS}, and only if nobody has
     * read it by then.**
     *
     * A push is what rings a phone whose app is not open, and it used to go in the same tick as the
     * socket frame that tells an open window. So a message arriving in a room somebody had open on
     * their laptop rang their phone too: the laptop marks it read the moment the room is in front, and
     * the "read" push that follows takes the phone's notification back — after the chime. Held for a
     * moment and asked again, a notification read on the device in use is never pushed at all. The
     * socket frame is not held: the device being read on needs it to be able to mark it read.
     */
    notified(delivery: NotificationDelivery): void {
        if (!this.held) {
            void this.send(delivery.userId, messageFor(delivery.notification, delivery.unreadCount));
            return;
        }
        this.held.jobs
            .enqueue(
                "push.notify",
                { userId: delivery.userId, notificationId: delivery.notification.id },
                { key: delivery.notification.id, delay: PUSH_GRACE_MS }
            )
            .catch((error: unknown) => {
                this.log.warn({ err: error, userId: delivery.userId }, "could not hold a push back");
            });
    }

    /** The held push, once it has waited: sent if the notification is still there and still unread. */
    private async pushIfUnread(userId: string, notificationId: string): Promise<void> {
        const notifications = this.held!.notifications;
        const notification = await notifications.unreadOne(userId, notificationId);
        if (!notification) {
            return;
        }
        await this.send(userId, messageFor(notification, await notifications.unreadCount(userId)));
    }

    read(event: { userId: string; ids: string[]; all: boolean; unreadCount: number }): void {
        // An FCM message is at most 4 KB; forty ids is well inside it, and "read everything" says the
        // rest. Nobody marks more than forty at once except through "all".
        const all = event.all || event.ids.length > 40;
        this.send(event.userId, { type: "read", ids: all ? [] : event.ids, all, unreadCount: event.unreadCount });
    }

    cleared(userId: string): void {
        this.send(userId, { type: "cleared" });
    }

    /** Fire and forget, on purpose: see the class comment. Awaitable for the tests. */
    send(userId: string, message: PushMessage): Promise<void> {
        const sending = this.deliver(userId, message).catch((error: unknown) => {
            this.log.warn({ err: error, userId }, "could not push a notification");
        });
        return sending;
    }

    private async deliver(userId: string, message: PushMessage): Promise<void> {
        if (!this.transport) {
            return;
        }
        const devices = await this.deliverableDevices(userId);
        if (devices.length === 0) {
            return;
        }
        const key = await this.keyFor(userId);
        const envelope = { ...seal(key, message) };
        const gone: string[] = [];
        await Promise.all(
            devices.map(async (device) => {
                const result = await this.transport!.send(device.token, envelope);
                if (result.outcome === "gone") {
                    gone.push(device.id);
                } else if (result.outcome === "failed") {
                    this.log.warn(
                        { device: device.id, status: result.status, reason: result.reason },
                        "FCM refused a push"
                    );
                }
            })
        );
        if (gone.length > 0) {
            this.log.info({ userId, devices: gone.length }, "forgot devices Google says are gone");
            await this.db.delete(pushDevices).where(inArray(pushDevices.id, gone));
        }
    }

    /**
     * The devices a push for this account may go to: none for a disabled account (L8), and only those
     * whose session family is still live (M8). Revoking a family deletes its rows already; this also
     * covers a family that simply expired, or was revoked by something that does not go through
     * `AuthService` (the command-line password reset). Skipped rather than deleted here, because a
     * lost-answer refresh leaves its family without a live link for a moment (`refreshAgain`).
     */
    private async deliverableDevices(userId: string): Promise<PushDeviceRow[]> {
        const rows = await this.db
            .select({ device: pushDevices })
            .from(pushDevices)
            .innerJoin(users, eq(users.id, pushDevices.userId))
            .where(and(eq(pushDevices.userId, userId), isNull(users.disabledAt), liveFamily()));
        return rows.map((row) => row.device);
    }

    // --- the key ----------------------------------------------------------------------------------

    /** The account's key, made on first use. Concurrent first uses agree: the insert does nothing twice. */
    private async keyFor(userId: string): Promise<{ id: string; secret: Buffer }> {
        const existing = await this.readKey(userId);
        if (existing) {
            return existing;
        }
        const secret = randomBytes(32);
        const sealed = this.box.seal(keyAad(userId), secret.toString("base64"));
        await this.db
            .insert(pushKeys)
            .values({
                userId,
                keyId: randomBytes(8).toString("base64url"),
                nonce: sealed.nonce,
                ciphertext: sealed.ciphertext
            })
            .onConflictDoNothing();
        const made = await this.readKey(userId);
        if (!made) {
            throw new Error("Could not make a push key");
        }
        return made;
    }

    private async readKey(userId: string): Promise<{ id: string; secret: Buffer } | undefined> {
        const [row] = await this.db.select().from(pushKeys).where(eq(pushKeys.userId, userId));
        if (!row) {
            return undefined;
        }
        const opened = this.box.open(keyAad(userId), { nonce: row.nonce, ciphertext: row.ciphertext });
        if (opened === undefined) {
            // `AUTH_SECRET` rotated with `SECRETS_KEY` unset. The old key is unrecoverable; a new one
            // is made, and every device picks it up the next time it registers, which is every launch.
            this.log.warn({ userId }, "the push key no longer opens; making a new one");
            await this.db.delete(pushKeys).where(eq(pushKeys.userId, userId));
            return undefined;
        }
        return { id: row.keyId, secret: Buffer.from(opened, "base64") };
    }
}

function keyAad(userId: string): string {
    return `push-key:${userId}`;
}

function toDto(row: PushDeviceRow): PushDevice {
    return {
        id: row.id,
        platform: row.platform as PushDevice["platform"],
        label: row.label,
        createdAt: row.createdAt.toISOString(),
        lastSeenAt: row.lastSeenAt.toISOString()
    };
}
