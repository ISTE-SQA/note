import type { PushDevice, PushDeviceRegisterRequest, PushMessage, PushRegistration } from "@note/protocol";
import { and, eq, inArray } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import { uuidv7 } from "uuidv7";
import type { SecretBox } from "../crypto/secretbox.js";
import type { Database } from "../db/index.js";
import { pushDevices, pushKeys, type PushDeviceRow } from "../db/schema.js";
import { notFound } from "../http/errors.js";
import type { Logger } from "../logger.js";
import type { NotificationDelivery } from "../shell/notifications.js";
import { bodyLimit, seal } from "./envelope.js";
import type { PushTransport } from "./fcm.js";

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
        private readonly log: Logger
    ) {}

    /** Whether anything will be sent. A server with no FCM credentials still takes registrations. */
    get delivering(): boolean {
        return this.transport !== undefined;
    }

    async register(userId: string, request: PushDeviceRegisterRequest): Promise<PushRegistration> {
        const key = await this.keyFor(userId);
        const now = new Date();
        // By token: the same installation registering again — every launch does — is the same row,
        // and one that has signed in as somebody else is moved to them rather than duplicated.
        const [row] = await this.db
            .insert(pushDevices)
            .values({
                id: uuidv7(),
                userId,
                platform: request.platform,
                token: request.token,
                label: request.label ?? ""
            })
            .onConflictDoUpdate({
                target: pushDevices.token,
                set: {
                    userId,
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

    notified(delivery: NotificationDelivery): void {
        const { notification } = delivery;
        const body = notification.body ?? undefined;
        this.send(delivery.userId, {
            type: "notification",
            id: notification.id,
            title: notification.title.slice(0, 200),
            ...(body && { body: body.length > bodyLimit ? `${body.slice(0, bodyLimit - 1)}…` : body }),
            kind: notification.kind,
            containerId: notification.containerId,
            createdAt: notification.createdAt,
            unreadCount: delivery.unreadCount
        });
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
        const devices = await this.db.select().from(pushDevices).where(eq(pushDevices.userId, userId));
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
