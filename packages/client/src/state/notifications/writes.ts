/**
 * The notification store's writes — mark read, mark all read, dismiss, clear all — each applied to the
 * rows at once, then reconciled with the count the server answers or rolled back.
 */
import { logger } from "@/lib/logger";
import { applyRead, type NotificationStore, type StoreCore } from "@/state/notifications/store-core";

/**
 * "Clear all" — a delete of everything the person has, not of the rows this tab happens to hold.
 * The cursor is closed along with the list, because a `hasMore` still pointing at a page that no
 * longer exists is how an emptied centre asks the sentinel for the next one for ever.
 */
async function clearAllRows(core: StoreCore): Promise<void> {
    const { transport, items, unread, cursor } = core;
    const previous = items.value;
    const previousUnread = unread.value;
    const previousCursor = cursor.value;
    if (previous.length === 0 && previousCursor === null) {
        return;
    }
    items.value = [];
    unread.value = 0;
    cursor.value = null;
    core.clears += 1;
    try {
        const { unreadCount } = await transport.clear();
        unread.value = unreadCount;
    } catch (error) {
        items.value = previous;
        unread.value = previousUnread;
        cursor.value = previousCursor;
        core.report("Could not clear your notifications", error);
    }
}

/** The store's optimistic writes. */
export type Mutations = Pick<NotificationStore, "markRead" | "markAllRead" | "dismiss" | "clearAll">;

/**
 * Marks these rows read, optimistically: the rows we hold drop their unread mark at once, the server's
 * count replaces ours, and a failure rolls both back — logged when `quiet`, reported otherwise.
 * Resolves whether the server took it.
 */
async function markRowsRead(core: StoreCore, ids: string[], options?: { quiet?: boolean }): Promise<boolean> {
    const { transport, items, unread } = core;
    if (ids.length === 0) {
        return true;
    }
    const previous = items.value;
    const previousUnread = unread.value;
    // Only rows we hold *and* know to be unread may lower the badge; anything further down the
    // list than this tab has loaded is the server's answer to correct.
    const unseen = previous.filter((item) => item.readAt === null && ids.includes(item.id)).length;
    applyRead(core, ids, false);
    unread.value = Math.max(0, unread.value - unseen);
    try {
        const { unreadCount } = await transport.markRead({ ids });
        unread.value = unreadCount;
        return true;
    } catch (error) {
        items.value = previous;
        unread.value = previousUnread;
        if (options?.quiet === true) {
            logger.debug("could not mark notifications read", error);
        } else {
            core.report("Could not mark that as read", error);
        }
        return false;
    }
}

/** Deletes one held row, optimistically; the server's count replaces ours, and a failure rolls back. */
async function dismissRow(core: StoreCore, id: string): Promise<void> {
    const { transport, items, unread } = core;
    const previous = items.value;
    const previousUnread = unread.value;
    const dropped = previous.find((item) => item.id === id);
    if (!dropped) {
        return;
    }
    items.value = previous.filter((item) => item.id !== id);
    if (dropped.readAt === null) {
        unread.value = Math.max(0, unread.value - 1);
    }
    try {
        const { unreadCount } = await transport.remove(id);
        unread.value = unreadCount;
    } catch (error) {
        items.value = previous;
        unread.value = previousUnread;
        core.report("Could not dismiss that notification", error);
    }
}

/** The optimistic writes: each applies locally, then takes the server's count or rolls back. */
export function createMutations(core: StoreCore): Mutations {
    const { transport, items, unread } = core;

    function markRead(ids: string[], options?: { quiet?: boolean }): Promise<boolean> {
        return markRowsRead(core, ids, options);
    }

    async function markAllRead(): Promise<void> {
        const previous = items.value;
        const previousUnread = unread.value;
        applyRead(core, [], true);
        unread.value = 0;
        try {
            const { unreadCount } = await transport.markRead({ all: true });
            unread.value = unreadCount;
        } catch (error) {
            items.value = previous;
            unread.value = previousUnread;
            core.report("Could not mark your notifications as read", error);
        }
    }

    function dismiss(id: string): Promise<void> {
        return dismissRow(core, id);
    }

    function clearAll(): Promise<void> {
        return clearAllRows(core);
    }

    return { markRead, markAllRead, dismiss, clearAll };
}
