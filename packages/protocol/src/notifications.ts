import { z } from "zod";
import { labelColorSchema } from "./containers.js";
import { idSchema } from "./ids.js";
import { queryBoolean } from "./query.js";

/**
 * Notifications. A workflow's `notify` step emits one; the platform persists it and fans
 * it out over the `notify` channel to the in-app centre.
 *
 * **That step is the only emitter, and nothing on the wire can emit** (ADR 0053). There is
 * no `POST /api/notifications`: the runner calls the service in-process, so everything below is the
 * read side — the rows, the list, the mutes — and the frames that push them.
 */

/**
 * The `source` of a notification a workflow sent: `workflow:<its container id>`.
 *
 * One source per workflow, so a mute is "stop this workflow interrupting me" (ADR 0053). The workflow
 * is named rather than the run or the node: a run is gone by the time anybody reaches for a mute, and
 * a graph whose notify step is replaced by an identical one is still the same thing that was too loud.
 */
export function workflowNotificationSource(workflowId: string): string {
    return `workflow:${workflowId}`;
}

/** The workflow a source names, or `undefined` for a source that is not a workflow's (rows from before ADR 0053). */
export function workflowIdOfSource(source: string): string | undefined {
    return source.startsWith("workflow:") ? source.slice("workflow:".length) || undefined : undefined;
}

/**
 * A button on the notification. `open` is the only kind the shell can act on by itself; anything else
 * is handed back to the plugin that emitted it, which is why `kind` is open text rather than an enum
 * the platform would have to keep extending.
 */
export const notificationActionSchema = z.object({
    id: z.string().min(1).max(64),
    label: z.string().min(1).max(120),
    kind: z.string().max(64).default("open")
});

export const notificationSchema = z.object({
    id: idSchema,
    /**
     * Who sent it: `workflow:<id>` ({@link workflowNotificationSource}). Half of the mute key. A row
     * stored before ADR 0053 says `shell` or a plugin id, and nothing emits under either any more.
     */
    source: z.string().min(1).max(120),
    /** The emitter's own classification — `workflow.notify` for everything a workflow sends. The other half. */
    kind: z.string().min(1).max(120),
    /** What it is about. Null only for notifications about the instance rather than about content. */
    containerId: idSchema.nullable(),
    title: z.string().min(1).max(200),
    body: z.string().max(2000).nullable(),
    /**
     * The glyph on the row: a lucide name, chosen by whoever emitted it. Null means "you pick one",
     * and the shell does — see `notifications/appearance.ts`, which is where the default lives
     * rather than here. A name this browser's icon set does not know resolves to the same default.
     */
    icon: z.string().max(64).nullable(),
    /**
     * What colour to draw that glyph, from the same eight-name palette a container is tagged with
     * ({@link labelColorSchema}). A name and never a hex, for the reason stated there: the shell
     * holds one token per name per theme, so a colour chosen in daylight is still legible at night.
     *
     * The platform attaches no meaning to any of them. A workflow that draws red for "this needs
     * you now" and slate for "for the record" is *its author's* priority scheme, which is the only
     * kind of priority scheme that survives contact with somebody else's inbox.
     */
    color: labelColorSchema.nullable(),
    /**
     * Read once what it is about is on screen, in a window that is in front (the workflow's notify step
     * decides). Optional because a copy or a server older than it says nothing, which means no.
     */
    readWhenOpened: z.boolean().optional(),
    actions: z.array(notificationActionSchema).max(4),
    /** How many emissions this row has absorbed through its dedup key (see `NotificationService.emit`). */
    count: z.number().int().min(1),
    readAt: z.iso.datetime().nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime()
});

/**
 * The page the notification centre asks for, named here because two sides have to agree on it.
 *
 * The desktop copy is keyed by `pathname + search` (ADR 0041), so warming this route means fetching
 * the URL the shell will ask with — `?limit=30` and not `?limit=25`. A number the client kept to
 * itself would be a row the copy holds and nothing ever reads.
 */
export const NOTIFICATION_PAGE_SIZE = 30;

export const notificationListQuerySchema = z.object({
    unreadOnly: queryBoolean.default(false),
    limit: z.coerce.number().int().min(1).max(100).default(NOTIFICATION_PAGE_SIZE),
    /** Keyset cursor: the `createdAt` of the last item of the previous page. */
    before: z.iso.datetime().optional()
});

export const notificationListResponseSchema = z.object({
    items: z.array(notificationSchema),
    /** Unread across everything, not just this page — it is what the rail badge shows. */
    unreadCount: z.number().int().nonnegative(),
    nextCursor: z.iso.datetime().nullable()
});

export const notificationReadRequestSchema = z
    .object({
        ids: z.array(idSchema).max(200).optional(),
        /** Marks everything read. Ignores `ids` when set. */
        all: z.boolean().optional()
    })
    .refine((value) => value.all === true || (value.ids?.length ?? 0) > 0, {
        message: "Name some notifications, or all of them"
    });

/** What both the read and the delete route answer with: the badge's new number. */
export const notificationCountSchema = z.object({
    unreadCount: z.number().int().nonnegative()
});

/**
 * One mute rule. `kind: "*"` mutes a whole source, and since every source is one workflow (ADR 0053)
 * that is the rule the settings dialog offers: "stop this workflow telling me things".
 */
export const notificationMuteSchema = z.object({
    source: z.string().min(1).max(120),
    kind: z.string().min(1).max(120).default("*")
});

export const notificationMutesSchema = z.object({
    mutes: z.array(notificationMuteSchema).max(200)
});

/**
 * A workflow that can put something in this person's centre: one they can read (ADR 0053). What the
 * settings dialog lists a mute switch for.
 */
export const notificationSourceSchema = z.object({
    workflowId: idSchema,
    title: z.string()
});

export type Notification = z.infer<typeof notificationSchema>;
export type NotificationAction = z.infer<typeof notificationActionSchema>;
export type NotificationListQuery = z.infer<typeof notificationListQuerySchema>;
export type NotificationListResponse = z.infer<typeof notificationListResponseSchema>;
export type NotificationMute = z.infer<typeof notificationMuteSchema>;
export type NotificationSource = z.infer<typeof notificationSourceSchema>;

// --- the `notify` channel ---------------------------------------------------------------------------

/** A new (or re-raised) notification, pushed to every socket the recipient has open. */
export const notificationEventSchema = z.object({
    channel: z.literal("notify"),
    type: z.literal("notification"),
    notification: notificationSchema,
    /** Unread total after this one, so the badge never has to ask. */
    unreadCount: z.number().int().nonnegative()
});

/**
 * Somebody read them — possibly in another tab, which is the whole point of pushing this. `all` and
 * `ids` mirror the request that caused it.
 */
export const notificationsReadEventSchema = z.object({
    channel: z.literal("notify"),
    type: z.literal("notificationsRead"),
    ids: z.array(idSchema),
    all: z.boolean(),
    unreadCount: z.number().int().nonnegative(),
    /**
     * The rows were **dismissed**, not merely read: a window holding them drops them. Optional so that
     * a shell older than the field keeps doing what it did — marks them read — which is still true.
     */
    removed: z.boolean().optional()
});

/**
 * The list was emptied, by this tab or another one. Carries no ids: "clear all" is not a set of
 * deletions a second tab could apply row by row — half its list may never have been loaded — so the
 * only honest instruction is "drop what you hold".
 */
export const notificationsClearedEventSchema = z.object({
    channel: z.literal("notify"),
    type: z.literal("notificationsCleared"),
    unreadCount: z.number().int().nonnegative()
});

/**
 * This person's mute rules changed, in another window or on another device (2026-12-14): the whole
 * set, as the write that changed it left it, because the route replaces the whole set too. Before
 * this, a second window kept showing the switches it had loaded until it was reloaded.
 */
export const notificationMutesChangedEventSchema = z.object({
    channel: z.literal("notify"),
    type: z.literal("notificationMutesChanged"),
    mutes: z.array(notificationMuteSchema)
});

export type NotificationEvent = z.infer<typeof notificationEventSchema>;
export type NotificationMutesChangedEvent = z.infer<typeof notificationMutesChangedEventSchema>;
export type NotificationsReadEvent = z.infer<typeof notificationsReadEventSchema>;
export type NotificationsClearedEvent = z.infer<typeof notificationsClearedEventSchema>;
