import { z } from "zod";
import { labelColorSchema } from "./containers.js";
import { idSchema } from "./ids.js";

/**
 * Notifications (Note.md §9). Something emits one through the platform; the platform persists it,
 * deduplicates it and fans it out over the `notify` channel to the in-app centre.
 *
 * **Who that "something" is, is settled by ADR 0053: a workflow the user drew.** Nothing in the
 * product notifies on its own initiative — the shapes below are general because the mechanism is, not
 * because a plugin is expected to reach for it.
 *
 * The emitter never addresses a socket, a browser or a device. It names a user and — almost always —
 * a container, and that container is what the ACL guard checks before anything is stored: a plugin
 * service may notify somebody about a container they can read, and about nothing else.
 */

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
    /** The plugin id that emitted it, or `shell` for the platform's own. Half of the mute key. */
    source: z.string().min(1).max(120),
    /** The emitter's own classification (`mail.received`, `export.ready`). The other half. */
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
    actions: z.array(notificationActionSchema).max(4),
    /** How many emissions this row has absorbed through {@link notificationEmitRequestSchema.dedupeKey}. */
    count: z.number().int().min(1),
    readAt: z.iso.datetime().nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime()
});

export const notificationEmitRequestSchema = z.object({
    /**
     * Who it is for. Optional for a user token, where it defaults to the caller — a plugin's *frontend*
     * may only ever notify the person looking at it. A service token must name one, and the platform
     * checks that user's permission on `containerId` before it stores anything.
     */
    userId: idSchema.optional(),
    containerId: idSchema.nullable().optional(),
    kind: z.string().min(1).max(120),
    title: z.string().min(1).max(200),
    body: z.string().max(2000).optional(),
    /** A lucide icon name. Absent, empty or unknown all mean "the default for this kind". */
    icon: z.string().max(64).nullable().optional(),
    /** A palette name. Absent means the row is drawn in the ordinary foreground colour. */
    color: labelColorSchema.nullable().optional(),
    actions: z.array(notificationActionSchema).max(4).optional(),
    /**
     * The dedup key of §9. Two emissions with the same key for the same user are one row: the second
     * bumps `count`, refreshes the text and marks it unread again. Absent means "never coalesce" —
     * which is right for anything a person is meant to count, and wrong for a mailbox that syncs
     * every minute.
     */
    dedupeKey: z.string().min(1).max(200).optional()
});

/** Same trap, same answer as `containers.ts`: `z.coerce.boolean()` turns the string "false" into true. */
const queryBoolean = z
    .union([z.boolean(), z.enum(["true", "false", "1", "0", ""])])
    .transform((value) => value === true || value === "true" || value === "1");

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
 * One mute rule. `kind: "*"` mutes a whole plugin — which is what the settings dialog offers first,
 * because "stop telling me about mail" is a more common thought than "stop telling me about mail I
 * have already read somewhere else".
 */
export const notificationMuteSchema = z.object({
    source: z.string().min(1).max(120),
    kind: z.string().min(1).max(120).default("*")
});

export const notificationMutesSchema = z.object({
    mutes: z.array(notificationMuteSchema).max(200)
});

export type Notification = z.infer<typeof notificationSchema>;
export type NotificationAction = z.infer<typeof notificationActionSchema>;
export type NotificationEmitRequest = z.infer<typeof notificationEmitRequestSchema>;
export type NotificationListQuery = z.infer<typeof notificationListQuerySchema>;
export type NotificationListResponse = z.infer<typeof notificationListResponseSchema>;
export type NotificationMute = z.infer<typeof notificationMuteSchema>;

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
    unreadCount: z.number().int().nonnegative()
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

export type NotificationEvent = z.infer<typeof notificationEventSchema>;
export type NotificationsReadEvent = z.infer<typeof notificationsReadEventSchema>;
export type NotificationsClearedEvent = z.infer<typeof notificationsClearedEventSchema>;
