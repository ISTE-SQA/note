/**
 * The notification store's reads: the first page and its refreshes (one at a time), the pages below
 * it, and the watcher that refreshes the list when the centre is opened.
 */
import { byNewest, type NotificationStore, type StoreCore } from "@/state/notifications/store-core";
import type { Notification } from "@note/protocol";
import { watch } from "vue";

/**
 * A fetched first page, with every held row that is newer than the page's newest kept on top.
 *
 * Anything that arrived over the socket while this request was in flight sorts above the
 * page's newest row and would otherwise be thrown away by its own answer.
 */
function mergeFirstPage(page: readonly Notification[], held: readonly Notification[]): Notification[] {
    const newest = page.reduce<string | undefined>(
        (top, item) => (top === undefined || item.createdAt > top ? item.createdAt : top),
        undefined
    );
    const known = new Set(page.map((item) => item.id));
    const pushed = held.filter((item) => !known.has(item.id) && (newest === undefined || item.createdAt > newest));
    return [...page, ...pushed].sort(byNewest);
}

/**
 * **One refresh at a time** (2026-11-21). A reconnect, a missed frame and the centre opening can
 * each ask in the same moment — the fourth export had fourteen list and approval reads in one
 * open — and on a phone each holds one of the six connections the window has to the app. A refresh
 * asked within a second of the one in flight is answered by it; one asked later runs once more
 * after it, so what is drawn is never much older than the ask.
 *
 * Returns the store's `refresh`, which runs `refreshOnce` under that rule.
 */
function coalesceRefreshes(refreshOnce: () => Promise<void>): () => Promise<void> {
    let refreshing: Promise<void> | undefined;
    let refreshStarted = 0;
    let refreshAgain = false;

    function refresh(): Promise<void> {
        if (refreshing) {
            refreshAgain ||= Date.now() - refreshStarted > 1_000;
            return refreshing;
        }
        refreshStarted = Date.now();
        refreshing = refreshOnce().finally(() => {
            refreshing = undefined;
            if (refreshAgain) {
                refreshAgain = false;
                void refresh();
            }
        });
        return refreshing;
    }

    return refresh;
}

/** The store's reads. */
export type Reading = Pick<NotificationStore, "refresh" | "ensureLoaded" | "loadMore">;

/**
 * Fetches the first page and puts it in place of the list, keeping rows pushed meanwhile. A page
 * asked for before a clear is thrown away; a failure is reported. One run of the store's `refresh`.
 */
async function fetchFirstPage(core: StoreCore): Promise<void> {
    const { transport, pageSize, items, unread, loading, cursor } = core;
    loading.value = true;
    const asked = core.clears;
    try {
        const page = await transport.list({ limit: pageSize });
        if (asked !== core.clears) {
            // Rows from before a clear, and the clear's own count stands. Loaded all the same:
            // the list is known to be empty.
            core.loadedOnce = true;
            return;
        }
        items.value = mergeFirstPage(page.items, items.value);
        cursor.value = page.nextCursor;
        unread.value = page.unreadCount;
        core.loadedOnce = true;
        // What was read somewhere while this window was not listening still has a toast up.
        const read = page.items.filter((item) => item.readAt !== null).map((item) => item.id);
        if (read.length > 0) {
            core.options.retract?.(read);
        }
    } catch (error) {
        core.report("Could not load your notifications", error);
    } finally {
        loading.value = false;
    }
}

/**
 * Appends the page below the ones held — unless there is none or a page is loading. A page asked for
 * before a clear is dropped; a failure is reported. The store's `loadMore`.
 */
async function fetchNextPage(core: StoreCore): Promise<void> {
    const { transport, pageSize, items, unread, loading, cursor } = core;
    if (cursor.value === null || loading.value) {
        return;
    }
    loading.value = true;
    const asked = core.clears;
    try {
        const page = await transport.list({ limit: pageSize, before: cursor.value });
        if (asked !== core.clears) {
            return;
        }
        const known = new Set(items.value.map((item) => item.id));
        items.value = [...items.value, ...page.items.filter((item) => !known.has(item.id))].sort(byNewest);
        cursor.value = page.nextCursor;
        unread.value = page.unreadCount;
    } catch (error) {
        core.report("Could not load more notifications", error);
    } finally {
        loading.value = false;
    }
}

/** The store's reads — the first page, its refreshes and the pages below — and the centre-open watcher. */
export function createReading(core: StoreCore): Reading {
    const { enabled, centreOpen } = core;
    let firstLoad: Promise<void> | undefined;

    const refresh = coalesceRefreshes(() => fetchFirstPage(core));

    /**
     * The tray is opened: the list it shows is fetched again.
     *
     * `ensureLoaded` only ever retried a *failed* first load, so a centre opened an hour after the
     * page was loaded drew whatever the socket had managed to deliver in between — and a frame
     * missed without a reconnect to notice it left the list and the badge disagreeing until
     * something else happened. One request, when somebody looks.
     */
    function openedCentre(): void {
        if (!enabled()) {
            return;
        }
        void (core.loadedOnce ? refresh() : ensureLoaded());
    }

    watch(centreOpen, (open) => {
        if (open) {
            openedCentre();
        }
    });

    function ensureLoaded(): Promise<void> {
        if (core.loadedOnce || !enabled()) {
            // The centre is mounted beside the other global dialogs, so it is alive over the login
            // view too. Asking for somebody's notifications before there is a somebody produces a 401
            // and a toast on the login screen, which is a worse first impression than an empty bell.
            return Promise.resolve();
        }
        firstLoad ??= refresh().finally(() => {
            // Cleared either way: a failed first load must be retryable when the centre is opened
            // again, and a successful one is guarded by `loadedOnce`.
            firstLoad = undefined;
        });
        return firstLoad;
    }

    function loadMore(): Promise<void> {
        return fetchNextPage(core);
    }

    return { refresh, ensureLoaded, loadMore };
}
