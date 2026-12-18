import {
    workflowNotificationSource,
    type Notification,
    type NotificationListQuery,
    type NotificationListResponse,
    type NotificationMute,
    type NotificationSource
} from "@note/protocol";
import { and, count, desc, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import type { AclService } from "../containers/acl.js";
import type { Database, Queryable } from "../db/index.js";
import { containers, notificationMutes, notifications, type NotificationRow } from "../db/schema.js";
import { internal, notFound } from "../http/errors.js";
import type { Logger } from "../logger.js";

/**
 * Notifications: stored, listed, read, muted, and handed to whoever is listening on the
 * `notify` channel.
 *
 * **A workflow's `notify` step is the only thing that emits one, and it does so in-process** (ADR 0053,
 * ADR 0053). There used to be a `POST /api/notifications` any plugin service or user token could call,
 * and since nothing did, all it still did was make every notification look as though it came from
 * `shell` — which is what left the per-plugin mute switches matching nothing. Now the source is the
 * workflow, so a mute is per workflow and means what it says.
 */

/** What the runner hands over. The recipient is the run's user, who is also who the ACL is asked about. */
export interface NotificationEmission {
    userId: string;
    /** The workflow container whose `notify` step this is. Becomes the source, and so the mute key. */
    workflowId: string;
    kind: string;
    /** What it is about, when a step upstream wired one in. */
    containerId: string | null;
    title: string;
    body?: string;
    /** A lucide name. Absent, empty or unknown all mean "the default for this kind". */
    icon?: string;
    color?: Notification["color"];
    /** Read once its container is on screen. See `notificationSchema.readWhenOpened`. */
    readWhenOpened?: boolean;
}

export interface NotificationDelivery {
    userId: string;
    notification: Notification;
    unreadCount: number;
}

/** Stores, lists, reads, mutes and clears notifications, and hands each delivery to the app's listeners. */
export class NotificationService {
    /**
     * Set by the app to the `notify` hub. A callback rather than an injected socket registry, for the
     * same reason `ContainerService.onChange` is one: the service stays usable in a test that has no
     * WebSocket anywhere in sight.
     */
    onNotification: ((delivery: NotificationDelivery) => void) | undefined;
    onRead:
        | ((event: { userId: string; ids: string[]; all: boolean; unreadCount: number; removed?: boolean }) => void)
        | undefined;
    onCleared: ((event: { userId: string }) => void) | undefined;

    constructor(
        private readonly db: Database,
        private readonly acl: AclService,
        private readonly log: Logger
    ) {}

    /**
     * Emits one. Resolves to `undefined` when the recipient has muted that workflow — a success rather
     * than a failure, so the step still finishes: the run did what it was drawn to do, and somebody
     * has said they would rather not hear about it.
     *
     * The container is checked against the recipient. A run acts with its user's authority, so a
     * graph could only have reached a container that user can read — but the id arrives on a wire
     * from a step upstream, and a title about a container somebody cannot open is a leak however it
     * got there.
     */
    async emit(emission: NotificationEmission): Promise<Notification | undefined> {
        const { userId, kind, containerId } = emission;
        const source = workflowNotificationSource(emission.workflowId);
        if (containerId) {
            await this.acl.require(userId, containerId, "view");
        }

        if (await this.isMuted(userId, source, kind)) {
            this.log.debug({ userId, source, kind }, "dropped a muted notification");
            return undefined;
        }

        const [row] = await this.db
            .insert(notifications)
            .values({
                id: uuidv7(),
                userId,
                source,
                kind,
                containerId,
                title: emission.title,
                body: emission.body ?? null,
                // Stored as given, resolved by the shell. Neither is validated against lucide here: the
                // icon set lives in the browser and this process has no list to check a name against,
                // so an unknown name is the client's problem to fall back from — which it does, by name.
                icon: emission.icon || null,
                color: emission.color ?? null,
                readWhenOpened: emission.readWhenOpened === true
            })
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

    /**
     * Marks read this person's unread notifications about one container that arrived at or after
     * `since`, and answers how many. Pushed like any read, so every window, toast and phone shade
     * entry follows.
     *
     * For what the platform knows has been dealt with without the person looking: a question in a
     * chat that was answered, withdrawn or stopped is no longer anything to be told about
     * (ADR 0235). A notification is not linked to the run that made it, so "about this chat, since
     * the question was asked" is the closest the rows can say; the caller narrows the moment.
     */
    async readAbout(userId: string, containerId: string, since: Date): Promise<number> {
        const now = new Date();
        const read = await this.db
            .update(notifications)
            .set({ readAt: now, updatedAt: now })
            .where(
                and(
                    eq(notifications.userId, userId),
                    eq(notifications.containerId, containerId),
                    gte(notifications.createdAt, since),
                    isNull(notifications.readAt)
                )
            )
            .returning({ id: notifications.id });
        if (read.length > 0) {
            const unread = await this.unreadCount(userId);
            this.onRead?.({ userId, ids: read.map((row) => row.id), all: false, unreadCount: unread });
        }
        return read.length;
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
        // A read as far as a phone's shade is concerned — the push cancels it the same way — and a
        // removal for every other window's list, which would otherwise keep the row, shown as read.
        this.onRead?.({ userId, ids: [id], all: false, unreadCount: unread, removed: true });
        return unread;
    }

    /**
     * Who holds a notification about any of `containerIds`, and which: recipient → notification ids.
     *
     * Asked by `destroyRows` (containers/service/demolition.ts) **inside the transaction that destroys
     * the containers, before the delete**: `notification.container_id` is `on delete cascade`, so after
     * the delete there is nothing left to ask. See {@link announceGone}.
     */
    async about(tx: Queryable, containerIds: readonly string[]): Promise<Map<string, string[]>> {
        const byUser = new Map<string, string[]>();
        if (containerIds.length === 0) {
            return byUser;
        }
        const rows = await tx
            .select({ id: notifications.id, userId: notifications.userId })
            .from(notifications)
            .where(sql`${notifications.containerId} = any(${sql.param([...containerIds])})`);
        for (const row of rows) {
            byUser.set(row.userId, [...(byUser.get(row.userId) ?? []), row.id]);
        }
        return byUser;
    }

    /**
     * Tells each recipient that notifications have gone with the containers they were about — the
     * frame a dismissal sends (`removed`, see {@link remove}), with the unread count as it now stands.
     * Called once the destroying delete has committed, with what {@link about} found before it.
     *
     * Before this, the cascade took the rows in silence: an open centre went on listing them, the
     * badge went on counting them, and a phone went on showing them, until a reload (2026-12-14).
     */
    async announceGone(byUser: ReadonlyMap<string, readonly string[]>): Promise<void> {
        for (const [userId, ids] of byUser) {
            const unread = await this.unreadCount(userId);
            this.onRead?.({ userId, ids: [...ids], all: false, unreadCount: unread, removed: true });
        }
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

    /** One of this person's notifications, if it is still there and still unread. */
    async unreadOne(userId: string, id: string): Promise<Notification | undefined> {
        const [row] = await this.db
            .select()
            .from(notifications)
            .where(and(eq(notifications.id, id), eq(notifications.userId, userId), isNull(notifications.readAt)))
            .limit(1);
        return row ? toDto(row) : undefined;
    }

    async unreadCount(userId: string): Promise<number> {
        const [row] = await this.db
            .select({ value: count() })
            .from(notifications)
            .where(and(eq(notifications.userId, userId), isNull(notifications.readAt)));
        return row?.value ?? 0;
    }

    // --- mutes ---------------------------------------------------------------------------------------

    /**
     * Every live workflow this person can read — the sources the settings dialog offers a switch for.
     *
     * Not search, which is what it was for a day: a filter-only search walks the whole instance's
     * workflows newest first and applies the ACL batch by batch, for four batches. On the development
     * instance the e2e accounts own 900 workflows newer than anybody's real ones, so the scan gave up
     * before it reached them and the dialog listed one workflow out of eight.
     *
     * So it is asked from this person's end instead: the trees they own or were given
     * (`resolveRoots`), plus the trees anything else shared with them sits in, then the workflows in
     * those trees through the one guard. The cost tracks what this account can see, not the instance.
     */
    async sources(userId: string): Promise<NotificationSource[]> {
        const rootIds = new Set((await this.acl.resolveRoots(userId)).keys());
        const shared = await this.acl.sharedWithUser(userId);
        if (shared.length > 0) {
            const sharedRoots = await this.db
                .selectDistinct({ rootId: containers.rootId })
                .from(containers)
                .where(
                    inArray(
                        containers.id,
                        shared.map((entry) => entry.containerId)
                    )
                );
            for (const row of sharedRoots) {
                rootIds.add(row.rootId);
            }
        }
        if (rootIds.size === 0) {
            return [];
        }

        const rows = await this.db
            .select({ id: containers.id, title: containers.title })
            .from(containers)
            .where(
                and(
                    eq(containers.type, "workflow"),
                    isNull(containers.deletedAt),
                    inArray(containers.rootId, [...rootIds])
                )
            );
        // A tree somebody shared one folder of is otherwise theirs, so the guard decides row by row.
        const readable = await this.acl.filterReadable(
            userId,
            rows.map((row) => row.id)
        );
        return rows
            .filter((row) => readable.has(row.id))
            .map((row) => ({ workflowId: row.id, title: row.title }))
            .sort((a, b) => a.title.localeCompare(b.title));
    }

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
                    seen.set(`${mute.source} ${mute.kind}`, mute);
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
                    // `*` is the whole-workflow switch; the exact kind is the fine-grained one.
                    inArray(notificationMutes.kind, ["*", kind])
                )
            )
            .limit(1);
        return row !== undefined;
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
        readWhenOpened: row.readWhenOpened,
        actions: (row.actions as Notification["actions"] | null) ?? [],
        count: row.count,
        readAt: row.readAt?.toISOString() ?? null,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString()
    };
}
