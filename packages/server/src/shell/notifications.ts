import type {
    Notification,
    NotificationEmitRequest,
    NotificationListQuery,
    NotificationListResponse,
    NotificationMute
} from "@note/protocol";
import { and, count, desc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import type { ServicePrincipal } from "../auth/principal.js";
import type { AclService } from "../containers/acl.js";
import type { Database } from "../db/index.js";
import { notificationMutes, notifications, type NotificationRow } from "../db/schema.js";
import { badRequest, forbidden, internal, notFound } from "../http/errors.js";
import type { Logger } from "../logger.js";

/**
 * Notifications (Note.md §9). Something emits one through the platform; the platform decides whether
 * the emitter may address that person about that container, deduplicates, persists, and hands the row
 * to whoever is listening on the `notify` channel.
 *
 * **In this product that "something" is a workflow's `notify` node and nothing else** (ADR 0053).
 * Nothing here enforces that — it is a rule about initiative, and no route shape expresses one — but
 * a second caller appearing in `packages/**` is a bug, not a feature.
 *
 * The interesting decision here is **who may notify whom**, because "send a message to a user id" is
 * otherwise a spam primitive available to any installed plugin:
 *
 * - A **plugin service** must name both a user and a container. The container must be one the plugin
 *   owns the type of (`resolveService`, the same rule as every other service route) *and* one the
 *   recipient can read. So a plugin can only tell someone about something they could already open —
 *   and since the title is written by the plugin, that also bounds what a notification can disclose.
 * - A **user token** may only ever notify itself. A browser plugin has no service token, and a
 *   notification it emits is attributed to `shell` rather than to the plugin, because a claim made
 *   from the browser is a claim the platform cannot check. (The consequence is honest and small: such
 *   a notification is muted by muting the shell, not the plugin.)
 *
 * Nothing here trusts `userId` from the request without one of those two checks having passed.
 */

export type NotificationActor = { kind: "user"; userId: string } | { kind: "service"; service: ServicePrincipal };

/** The platform's own emissions, and anything a browser claims. See the class comment. */
export const shellSource = "shell";

export interface NotificationDelivery {
    userId: string;
    notification: Notification;
    unreadCount: number;
}

export class NotificationService {
    /**
     * Set by the app to the `notify` hub. A callback rather than an injected socket registry, for the
     * same reason `ContainerService.onChange` is one: the service stays usable in a test that has no
     * WebSocket anywhere in sight.
     */
    onNotification: ((delivery: NotificationDelivery) => void) | undefined;
    onRead: ((event: { userId: string; ids: string[]; all: boolean; unreadCount: number }) => void) | undefined;
    onCleared: ((event: { userId: string }) => void) | undefined;

    constructor(
        private readonly db: Database,
        private readonly acl: AclService,
        private readonly log: Logger
    ) {}

    /**
     * Emits one. Resolves to `undefined` when the recipient has muted it — the emitter is told the
     * call succeeded, because from its point of view it did: it is not entitled to know what somebody
     * has chosen not to hear.
     */
    async emit(actor: NotificationActor, request: NotificationEmitRequest): Promise<Notification | undefined> {
        const { userId, source, containerId } = await this.authorise(actor, request);

        if (await this.isMuted(userId, source, request.kind)) {
            this.log.debug({ userId, source, kind: request.kind }, "dropped a muted notification");
            return undefined;
        }

        const values = {
            userId,
            source,
            kind: request.kind,
            containerId,
            title: request.title,
            body: request.body ?? null,
            // Stored as given, resolved by the shell. Neither is validated against lucide here: the
            // icon set lives in the browser and this process has no list to check a name against, so
            // an unknown name is the client's problem to fall back from — which it does, by name.
            icon: request.icon || null,
            color: request.color ?? null,
            actions: request.actions ?? []
        };

        const [row] = request.dedupeKey
            ? await this.db
                  .insert(notifications)
                  .values({ id: uuidv7(), ...values, dedupeKey: request.dedupeKey })
                  .onConflictDoUpdate({
                      target: [notifications.userId, notifications.source, notifications.kind, notifications.dedupeKey],
                      targetWhere: sql`dedupe_key is not null`,
                      set: {
                          ...values,
                          // The point of a dedup key: the second "your mailbox has new messages" is
                          // the same line, counted twice and raised again rather than added to a list
                          // nobody will then read to the bottom of.
                          count: sql`${notifications.count} + 1`,
                          readAt: null,
                          updatedAt: new Date()
                      }
                  })
                  .returning()
            : await this.db
                  .insert(notifications)
                  .values({ id: uuidv7(), ...values })
                  .returning();
        if (!row) {
            throw internal("Could not store the notification");
        }

        const notification = toDto(row);
        const unread = await this.unreadCount(userId);
        this.onNotification?.({ userId, notification, unreadCount: unread });
        return notification;
    }

    async list(userId: string, query: NotificationListQuery): Promise<NotificationListResponse> {
        const conditions = [eq(notifications.userId, userId)];
        if (query.unreadOnly) {
            conditions.push(isNull(notifications.readAt));
        }
        if (query.before) {
            conditions.push(lt(notifications.createdAt, new Date(query.before)));
        }

        // One extra row is the cursor test: asking for `limit + 1` and handing back `limit` is how the
        // client knows there is another page without a second count query.
        const rows = await this.db
            .select()
            .from(notifications)
            .where(and(...conditions))
            .orderBy(desc(notifications.createdAt), desc(notifications.id))
            .limit(query.limit + 1);

        const items = rows.slice(0, query.limit);
        return {
            items: items.map(toDto),
            unreadCount: await this.unreadCount(userId),
            nextCursor: rows.length > query.limit ? (items.at(-1)?.createdAt.toISOString() ?? null) : null
        };
    }

    async markRead(userId: string, request: { ids?: string[]; all?: boolean }): Promise<number> {
        const now = new Date();
        if (request.all) {
            await this.db
                .update(notifications)
                .set({ readAt: now, updatedAt: now })
                .where(and(eq(notifications.userId, userId), isNull(notifications.readAt)));
        } else if (request.ids && request.ids.length > 0) {
            await this.db
                .update(notifications)
                .set({ readAt: now, updatedAt: now })
                .where(
                    and(
                        eq(notifications.userId, userId),
                        inArray(notifications.id, request.ids),
                        isNull(notifications.readAt)
                    )
                );
        }

        const unread = await this.unreadCount(userId);
        // Pushed even to the tab that asked, and deliberately: the other tabs are the reason this
        // exists, and one redundant frame is cheaper than a client that has to guess.
        this.onRead?.({ userId, ids: request.ids ?? [], all: request.all === true, unreadCount: unread });
        return unread;
    }

    async remove(userId: string, id: string): Promise<number> {
        const deleted = await this.db
            .delete(notifications)
            .where(and(eq(notifications.id, id), eq(notifications.userId, userId)))
            .returning({ id: notifications.id });
        if (deleted.length === 0) {
            throw notFound("No such notification");
        }
        const unread = await this.unreadCount(userId);
        this.onRead?.({ userId, ids: [id], all: false, unreadCount: unread });
        return unread;
    }

    /**
     * Empties the centre.
     *
     * Deliberately not "delete the rows this tab is holding": the list is paged, so a client can only
     * name what it has scrolled to, and a "clear all" that left everything below the fold behind would
     * be a lie the first time somebody had read past the first page. The predicate is the user, and
     * the answer is therefore always zero unread.
     */
    async clear(userId: string): Promise<number> {
        await this.db.delete(notifications).where(eq(notifications.userId, userId));
        this.onCleared?.({ userId });
        return 0;
    }

    async unreadCount(userId: string): Promise<number> {
        const [row] = await this.db
            .select({ value: count() })
            .from(notifications)
            .where(and(eq(notifications.userId, userId), isNull(notifications.readAt)));
        return row?.value ?? 0;
    }

    // --- mutes ---------------------------------------------------------------------------------------

    async mutes(userId: string): Promise<NotificationMute[]> {
        const rows = await this.db
            .select({ source: notificationMutes.source, kind: notificationMutes.kind })
            .from(notificationMutes)
            .where(eq(notificationMutes.userId, userId));
        return rows;
    }

    /** Replaces the whole set: the settings dialog edits a list, so it sends one. */
    async setMutes(userId: string, mutes: NotificationMute[]): Promise<NotificationMute[]> {
        await this.db.transaction(async (tx) => {
            await tx.delete(notificationMutes).where(eq(notificationMutes.userId, userId));
            if (mutes.length > 0) {
                // Deduplicated here rather than trusted: the unique index would otherwise turn a
                // client that sent the same rule twice into a 500.
                const seen = new Map<string, NotificationMute>();
                for (const mute of mutes) {
                    seen.set(`${mute.source} ${mute.kind}`, mute);
                }
                await tx.insert(notificationMutes).values(
                    [...seen.values()].map((mute) => ({
                        id: uuidv7(),
                        userId,
                        source: mute.source,
                        kind: mute.kind
                    }))
                );
            }
        });
        return this.mutes(userId);
    }

    private async isMuted(userId: string, source: string, kind: string): Promise<boolean> {
        const [row] = await this.db
            .select({ id: notificationMutes.id })
            .from(notificationMutes)
            .where(
                and(
                    eq(notificationMutes.userId, userId),
                    eq(notificationMutes.source, source),
                    // `*` is the whole-plugin switch; the exact kind is the fine-grained one.
                    inArray(notificationMutes.kind, ["*", kind])
                )
            )
            .limit(1);
        return row !== undefined;
    }

    // --- internals -----------------------------------------------------------------------------------

    private async authorise(
        actor: NotificationActor,
        request: NotificationEmitRequest
    ): Promise<{ userId: string; source: string; containerId: string | null }> {
        if (actor.kind === "user") {
            if (request.userId && request.userId !== actor.userId) {
                throw forbidden("A user session may only notify its own account");
            }
            const containerId = request.containerId ?? null;
            if (containerId) {
                await this.acl.require(actor.userId, containerId, "view");
            }
            return { userId: actor.userId, source: shellSource, containerId };
        }

        const userId = request.userId;
        if (!userId) {
            throw badRequest("A service must say which user the notification is for");
        }
        const containerId = request.containerId ?? null;
        if (!containerId) {
            // Without a container there is nothing to check a service against, and "any plugin may
            // send any user any text" is not a permission this platform hands out.
            throw badRequest("A service must say which container the notification is about");
        }

        // Two checks, and both are necessary. The first is the plugin's own authority — it owns the
        // container's type (D9). The second is the recipient's: telling somebody about a container
        // they cannot open would leak whatever the emitter chose to put in the title.
        if (!(await this.acl.resolveService(actor.service, containerId))) {
            throw forbidden("This plugin does not own that container");
        }
        if (!(await this.acl.resolve(userId, containerId))) {
            throw forbidden("That user cannot read that container");
        }
        return { userId, source: actor.service.pluginId, containerId };
    }
}

function toDto(row: NotificationRow): Notification {
    return {
        id: row.id,
        source: row.source,
        kind: row.kind,
        containerId: row.containerId,
        title: row.title,
        body: row.body,
        icon: row.icon,
        // `text` in the table and an enum on the wire, the same pair `container.color` is, and cast
        // the same way: the column is the palette name a validated request carried.
        color: (row.color as Notification["color"]) ?? null,
        actions: (row.actions as Notification["actions"] | null) ?? [],
        count: row.count,
        readAt: row.readAt?.toISOString() ?? null,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString()
    };
}
