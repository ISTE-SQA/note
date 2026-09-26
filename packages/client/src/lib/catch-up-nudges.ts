import type { SyncContainers } from "@note/protocol";

/** The event a plugin's `containers.onChanged` listener receives. */
export interface ChangeNudge {
    containerId: string;
    parentId: string | null;
    change: string;
}

/**
 * The nudges a **catch-up** never sent, rebuilt from its rows.
 *
 * A change that happens while a socket is up arrives twice: the row, pushed with `watermark: 0`, and
 * a `containerChanged` nudge after it (ADR 0148). A catch-up — the desktop app asking for everything
 * since its watermark after a reconnect, which is what waking from sleep is — sends only the rows,
 * under the watermark it reached. The shell's own tree is filled from rows and was right; every
 * plugin view listens for nudges, so a room, a mailbox or a list left open over a sleep stayed as it
 * was before the machine slept and showed nothing that had arrived meanwhile.
 *
 * So a frame with a watermark gets one nudge per row, and one per removed id. The first copy
 * (`since: 0`) is sent with watermark 0, and gets none: there is no view that was drawn before it.
 * The word is `updated` (or `deleted`) because a row says what a container is now, not how it got
 * there — which every listener already has to handle, since a nudge can be for a change it never saw
 * the start of.
 */
export function catchUpNudges(frame: Pick<SyncContainers, "rows" | "removed" | "watermark">): ChangeNudge[] {
    if (!(frame.watermark > 0)) {
        return [];
    }
    return [
        ...frame.rows.map((row) => ({
            containerId: row.id,
            parentId: row.parentId,
            change: row.deletedAt ? "deleted" : "updated"
        })),
        // Destroyed rather than trashed: no row is left to say where it was.
        ...frame.removed.map((id) => ({ containerId: id, parentId: null, change: "deleted" }))
    ];
}

/**
 * One nudge per content document a frame names, as `change: "content"` (ADR 0219).
 *
 * The one change the platform had no nudge for: a service writing a mail body or a chat message, or
 * somebody typing in a page another view shows the text of. It arrives live once the document
 * settles, and in a catch-up for what changed while the socket was down. The frame's own row says
 * where the container is when it carries one; otherwise the window's store does, and a container the
 * window has never seen has nothing drawn from it to go stale.
 */
export function contentNudges(
    frame: Pick<SyncContainers, "rows" | "documents">,
    parentOf: (containerId: string) => string | null
): ChangeNudge[] {
    const carried = new Map(frame.rows.map((row) => [row.id, row.parentId]));
    return (frame.documents ?? [])
        .filter((document) => document.kind === "content")
        .map((document) => ({
            containerId: document.containerId,
            parentId: carried.get(document.containerId) ?? parentOf(document.containerId),
            change: "content"
        }));
}
