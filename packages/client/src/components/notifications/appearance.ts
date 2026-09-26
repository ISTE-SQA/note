import { ensureIcons, knownIcon, resolveIcon } from "@/components/sidebar/icons";
import type { Notification } from "@note/protocol";
import type { Component } from "vue";

/**
 * How a notification is drawn: which glyph, and what colour it is in.
 *
 * Both are the *emitter's* to choose (`protocol/notifications.ts`), and for the one emitter this
 * product has that means the person who drew the workflow: the Notify step carries an icon and a
 * palette colour, either set on the step or wired into it from something upstream. Neither carries a
 * meaning the platform assigns — a row is red because somebody decided that this thing being late is
 * worth a red row, which is the only kind of priority a notification centre can honestly show.
 *
 * This module exists so the fallbacks live in **one** place. The row draws them, the hover preview
 * draws them, and a toast would if one ever did; three copies of "bell, unless it is a workflow"
 * would drift the first time one of them was improved.
 */

/**
 * The glyph when nobody chose one — and, because {@link resolveIcon} answers the fallback for a name
 * it does not know, also when somebody chose one this browser's lucide build has never heard of.
 *
 * By `kind` rather than by `source`. The source has named the workflow only since ADR 0053, and a row
 * stored before that says `shell` while its kind already said `workflow.notify` — so the kind is the
 * question both generations of row answer the same way.
 */
export function defaultIconName(notification: Pick<Notification, "kind">): string {
    return notification.kind.startsWith("workflow.") ? "workflow" : "bell";
}

/** The icon component for a row. Starts the icon set loading, so a caller needs nothing else. */
export function notificationIcon(notification: Pick<Notification, "kind" | "icon">): Component {
    ensureIcons();
    // `knownIcon` and not "did `resolveIcon` hand back the fallback": the fallback is the `file`
    // glyph, so that test would also send a workflow that deliberately asked for `file` to the
    // default. Falling through to {@link defaultIconName} is for names that do not exist.
    return resolveIcon(knownIcon(notification.icon) ? notification.icon : defaultIconName(notification));
}

/**
 * The glyph's colour, as an inline style — or nothing, which leaves it in the row's own foreground.
 *
 * A token name and never a value, so the same notification is legible in both themes: `--note-label-*`
 * is redefined under `.dark`, exactly as it is for a container's colour or a workspace's.
 */
export function notificationTint(notification: Pick<Notification, "color">): { color: string } | undefined {
    return notification.color ? { color: `var(--note-label-${notification.color})` } : undefined;
}
