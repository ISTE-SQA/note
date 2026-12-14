import { connection } from "@/lib/connection";
import { announceNotification, retractNotifications } from "@/lib/desktop-notifications";
import { desktopServerSocket } from "@/lib/desktop-server";
import { logger } from "@/lib/logger";
import { api, authStatus } from "@/state/auth";
import { createOpening } from "@/state/notifications/opening";
import { createReading, type Reading } from "@/state/notifications/reading";
import {
    applyRead,
    byNewest,
    createCore,
    type NotificationStore,
    type NotificationStoreOptions,
    type StoreCore
} from "@/state/notifications/store-core";
import { createMutations } from "@/state/notifications/writes";
import type { Notification, NotificationAction, NotificationMute, ServerMessage } from "@note/protocol";
import { computed, watch, type ComputedRef, type Ref } from "vue";

/**
 * The notification centre's state, as a module-scope singleton in the same style as
 * `state/containers.ts`: plain refs, no store framework. One list per tab, read by the rail's badge,
 * by the centre and by the settings dialog's mute section.
 *
 * Everything that changes the badge is *pushed*: the server sends the authoritative `unreadCount` with
 * every `notify` frame, so the number on the rail is never computed from a page of rows this tab
 * happens to hold — half the list may not be loaded, and a second tab may have read something.
 * Local mutations are optimistic and then reconciled with the count the call returns.
 *
 * The store is built by a factory that takes its transport, its socket and its navigation, and the
 * singleton below is one instance of it. That is what makes it testable in the `node` environment
 * (see `test/notifications.test.ts`): the real transport reaches the network, and the real navigation
 * drags in the router, which needs a DOM.
 *
 * The factory's parts live in `state/notifications/` — the shared core and the public types, the
 * reads, the writes, and opening what a notification is about. This module keeps the mutes, the
 * badge, what a pushed frame does, the wiring to the socket and the session, and the shell's instance.
 */

export type {
    NotificationStore,
    NotificationStoreOptions,
    NotificationTransport
} from "@/state/notifications/store-core";

type Muting = Pick<NotificationStore, "isMuted" | "ensureMutesLoaded" | "setMuted"> & {
    /**
     * Reads the rules again if they were loaded: after a reconnect, a `notificationMutesChanged`
     * pushed while the socket was down was missed.
     */
    reloadMutes(): void;
};

/** The mute rules the settings dialog edits. */
function createMuting(core: StoreCore): Muting {
    const { transport, mutes } = core;
    let mutesLoad: Promise<void> | undefined;

    function isMuted(source: string, kind = "*"): boolean {
        return mutes.value.some((mute) => mute.source === source && mute.kind === kind);
    }

    let loaded = false;

    function ensureMutesLoaded(): Promise<void> {
        mutesLoad ??= transport
            .listMutes()
            .then((rules) => {
                mutes.value = rules;
                loaded = true;
            })
            .catch((error: unknown) => {
                mutesLoad = undefined;
                core.report("Could not load your notification settings", error);
            });
        return mutesLoad;
    }

    async function setMuted(source: string, kind: string, muted: boolean): Promise<void> {
        if (isMuted(source, kind) === muted) {
            return;
        }
        const previous = mutes.value;
        const next = muted
            ? [...previous, { source, kind }]
            : previous.filter((mute) => !(mute.source === source && mute.kind === kind));
        mutes.value = next;
        try {
            // The route replaces the whole set, so the answer is the truth about every rule, not only
            // the one that just changed.
            mutes.value = await transport.setMutes(next);
        } catch (error) {
            mutes.value = previous;
            core.report("Could not save that notification setting", error);
        }
    }

    function reloadMutes(): void {
        if (loaded) {
            mutesLoad = undefined;
            void ensureMutesLoaded();
        }
    }

    return { isMuted, ensureMutesLoaded, setMuted, reloadMutes };
}

/**
 * The number on the bell — the server's, **except when this tab holds the whole list**.
 *
 * The count is the server's on purpose: the list is paged, so a badge counted from the rows this
 * tab happens to have would be wrong the moment somebody had more than a page of them. What that
 * leaves is the case the count and the list can disagree in without either being wrong — and a
 * badge saying three over a tray with nothing unread in it is not a distinction anybody is going
 * to make on its behalf. So when there is no next page, the rows *are* the whole list and they
 * are what the badge counts; with a page below, the server's number stands.
 *
 * Writable, because everything that has a count from the server assigns one. A write reaches the
 * underlying ref and is read back through this, so an assignment made while the whole list is
 * held shows as what the list says — which is the point.
 */
function createShownUnread(core: StoreCore): Ref<number> {
    const { items, unread, cursor } = core;
    return computed({
        get: () => (cursor.value === null ? items.value.filter((item) => item.readAt === null).length : unread.value),
        set: (value: number) => {
            unread.value = value;
        }
    });
}

/** What a pushed `notify` frame does to the store. Every other channel is ignored. */
function applyFrame(core: StoreCore, message: ServerMessage): void {
    if (message.channel !== "notify") {
        return;
    }
    const { items, unread, cursor, options } = core;
    if (message.type === "notification") {
        receive(core, message.notification, message.unreadCount);
    } else if (message.type === "notificationsRead") {
        // Somebody read them, very probably in another tab. Same change, applied locally.
        if (message.removed === true) {
            // Dismissed there: gone here too, rather than left behind as read.
            const gone = new Set(message.ids);
            items.value = items.value.filter((item) => !gone.has(item.id));
        } else {
            applyRead(core, message.ids, message.all);
        }
        unread.value = message.unreadCount;
        options.retract?.(message.all ? "all" : message.ids);
    } else if (message.type === "notificationMutesChanged") {
        // Set in another window or on another device: the whole set, as that write left it.
        core.mutes.value = message.mutes;
    } else if (message.type === "notificationsCleared") {
        // Emptied somewhere else. There is nothing left to page to, so the cursor goes too.
        core.clears += 1;
        items.value = [];
        cursor.value = null;
        unread.value = message.unreadCount;
        options.retract?.("all");
    }
}

/**
 * A new row, or one the server deduplicated onto an id we already hold — the emission bumped its
 * `count` and made it unread again, and it is the same row, not a second one.
 */
function receive(core: StoreCore, notification: Notification, unreadCount: number): void {
    core.items.value = [...core.items.value.filter((item) => item.id !== notification.id), notification].sort(byNewest);
    core.unread.value = unreadCount;
    if (notification.readAt === null) {
        // A re-raise announces again, because that is what a re-raise *is*: the same thing
        // said a second time, marked unread again. One that arrives already read is a row the
        // server is correcting, not news.
        core.options.announce?.(notification, { centreOpen: core.centreOpen.value });
        if (notification.containerId) {
            core.options.prefetch?.(notification.containerId);
        }
    }
}

/**
 * Connects the store to its socket, the session and the reconnect signals, in that order, and
 * returns what undoes all of it.
 */
function wireStore(core: StoreCore, reading: Reading, muting: Muting): () => void {
    const { options, enabled } = core;
    const unsubscribe = options.subscribe?.((message) => applyFrame(core, message)) ?? (() => {});

    /**
     * The first load happens when there is somebody to load for, not when somebody asks.
     *
     * `ensureLoaded` refuses while nobody is signed in — the centre is mounted over the login view
     * too, and asking there is a 401 and a toast on the login screen. The bell asks once, on mount,
     * and on a reload it can easily mount inside the moment before the session has resolved: the
     * refusal then stands for the life of the tab, because nothing asks again. The badge afterwards
     * is whatever the socket has pushed since — so anything that arrived while the tab was away is
     * not in it, and the number only becomes true when the tray is opened. That is the "sometimes
     * the count is wrong" this is.
     *
     * The *transition* and not the state: a store built when somebody is already signed in is left
     * alone, because the bell's own ask covers that, and fetching a list nobody has asked about is
     * what this store deliberately does not do.
     */
    const stopWaiting = watch(
        () => enabled(),
        (on, was) => {
            if (on) {
                void reading.ensureLoaded();
            } else if (was) {
                // Signed out. The next account's notifications are not this one's.
                core.loadedOnce = false;
                core.items.value = [];
                core.cursor.value = null;
                core.unread.value = 0;
            }
        }
    );

    /**
     * A reconnect means every `notify` frame in between was missed — including the count. The first
     * page is refetched, which also trims a list that had been paged out; anything below the first
     * page is a scroll away and was not on screen.
     */
    const stopWatching = options.connectionState
        ? watch(options.connectionState, (state, previous) => {
              if (state === "open" && previous !== "open") {
                  muting.reloadMutes();
                  if (core.loadedOnce) {
                      void reading.refresh();
                  }
              }
          })
        : () => {};

    const stopMissing =
        options.missed?.(() => {
            if (core.loadedOnce && enabled()) {
                void reading.refresh();
            }
        }) ?? (() => {});

    return () => {
        unsubscribe();
        stopWaiting();
        stopWatching();
        stopMissing();
    };
}

/**
 * Builds one notification store over the given transport, socket and navigation. The shell's
 * singleton below is one; tests build their own with fakes.
 *
 * The parts are created in a fixed order — reads (with the centre-open watcher), writes, opening,
 * mutes, the badge, then the socket and session wiring — which is the order the store's watchers
 * were always created in.
 */
export function createNotificationStore(options: NotificationStoreOptions): NotificationStore {
    const core = createCore(options);
    const reading = createReading(core);
    const mutations = createMutations(core);
    const opening = createOpening(core, reading, mutations.markRead);
    const muting = createMuting(core);
    const shownUnread = createShownUnread(core);
    const dispose = wireStore(core, reading, muting);

    return {
        notifications: computed(() => core.items.value),
        unreadCount: shownUnread,
        centreOpen: core.centreOpen,
        takeFocusBack: opening.takeFocusBack,
        loading: core.loading,
        hasMore: computed(() => core.cursor.value !== null),
        mutes: core.mutes,
        ensureLoaded: reading.ensureLoaded,
        refresh: reading.refresh,
        loadMore: reading.loadMore,
        markRead: mutations.markRead,
        markAllRead: mutations.markAllRead,
        dismiss: mutations.dismiss,
        clearAll: mutations.clearAll,
        openNotification: opening.openNotification,
        activate: opening.activate,
        runAction: opening.runAction,
        ensureMutesLoaded: muting.ensureMutesLoaded,
        setMuted: muting.setMuted,
        isMuted: muting.isMuted,
        dispose
    };
}

// --- the shell's one instance ---------------------------------------------------------------------

const store = createNotificationStore({
    transport: {
        list: (options) => api.listNotifications(options),
        markRead: (request) => api.markNotificationsRead(request),
        remove: (id) => api.deleteNotification(id),
        clear: () => api.clearNotifications(),
        listMutes: () => api.listNotificationMutes(),
        setMutes: (next) => api.setNotificationMutes(next)
    },
    subscribe: (listener) => connection.on(listener),
    connectionState: connection.state,
    missed: (listener) => {
        // The app's own socket back from `false` — the first answer is not a reconnection.
        const stopServer = watch(desktopServerSocket, (online, previous) => {
            if (online === true && previous === false) {
                listener();
            }
        });
        // And a window back from the background after long enough for the app to have been frozen
        // or asleep in it: Android stops a backgrounded app's Node within seconds.
        let hiddenAt: number | undefined;
        const visibility = (): void => {
            if (document.visibilityState === "hidden") {
                hiddenAt = Date.now();
            } else if (hiddenAt !== undefined && Date.now() - hiddenAt > 10_000) {
                hiddenAt = undefined;
                listener();
            }
        };
        globalThis.document?.addEventListener("visibilitychange", visibility);
        return () => {
            stopServer();
            globalThis.document?.removeEventListener("visibilitychange", visibility);
        };
    },
    retract: retractNotifications,
    enabled: () => authStatus.value === "authenticated",
    // Held back while what it is about is on screen in a window in front (`notification-attention.ts`).
    // Imported when it is needed, for the same two reasons as `open` below.
    announce: (notification, context) =>
        void import("@/state/notification-attention")
            .then(({ announceUnlessSeen }) =>
                announceUnlessSeen(notification, () => announceNotification(notification, context))
            )
            .catch((error: unknown) => logger.warn("could not decide whether to show a notification", error)),
    // Imported when it is needed, like `open` below: it reaches the plugin loader and the store.
    prefetch: (containerId) =>
        void import("@/state/notifications/prefetch")
            .then(({ prefetchNotified }) => prefetchNotified(containerId))
            .catch((error: unknown) => logger.debug("could not prefetch a notification's container", error)),
    async open(containerId: string): Promise<void> {
        // Imported at the point of use rather than at the top of the file: `navigate` pulls in the
        // router, whose history object needs a `window` at module scope, and this module is unit
        // tested in a `node` environment. It also breaks what would otherwise be an import cycle
        // through `state/containers`.
        const { openWhereShown } = await import("@/components/search/navigate");
        await openWhereShown(containerId);
    }
});

/** Newest first, on the same keyset the server pages by. */
export const notifications: ComputedRef<Notification[]> = store.notifications;

/** Unread across everything, not just the loaded page — the rail's badge. Always server-given. */
export const unreadCount: Ref<number> = store.unreadCount;

/** Whether the centre is showing. The rail's bell toggles this. */
export const centreOpen: Ref<boolean> = store.centreOpen;

/** Whether a page is being fetched. */
export const loading: Ref<boolean> = store.loading;
/** Whether there is a page below the ones held. */
export const hasMore: ComputedRef<boolean> = store.hasMore;
/** The person's mute rules, once {@link ensureMutesLoaded} has fetched them. */
export const mutes: Ref<NotificationMute[]> = store.mutes;

/** Loads the first page once there is somebody signed in; see {@link NotificationStore.ensureLoaded}. */
export function ensureNotificationsLoaded(): Promise<void> {
    return store.ensureLoaded();
}

/** Appends the next page, if there is one and none is loading. */
export function loadMore(): Promise<void> {
    return store.loadMore();
}

/** See {@link NotificationStore.markRead}. */
export function markRead(ids: string[], options?: { quiet?: boolean }): Promise<boolean> {
    return store.markRead(ids, options);
}

/** Marks every notification read, the unloaded pages included. */
export function markAllRead(): Promise<void> {
    return store.markAllRead();
}

/** Deletes one notification, optimistically. */
export function dismiss(id: string): Promise<void> {
    return store.dismiss(id);
}

/** See {@link NotificationStore.clearAll}. */
export function clearAll(): Promise<void> {
    return store.clearAll();
}

/** See {@link NotificationStore.takeFocusBack}. Asked by the bell's popover as it closes. */
export function takeFocusBack(): boolean {
    return store.takeFocusBack();
}

/** See {@link NotificationStore.openNotification}. */
export function openNotification(notification: Notification): Promise<void> {
    return store.openNotification(notification);
}

/**
 * Opens the notification with this id, for the desktop app's native toast (ADR 0053).
 *
 * `watchNativeNotifications` in `ShellView` is the one caller. An id this tab cannot place — a
 * reload, or the app's collapsed "several arrived at once" toast, which carries none — opens the
 * centre instead.
 */
export function activateNotification(id: string, containerId?: string): Promise<void> {
    return store.activate(id, containerId);
}

/** See {@link NotificationStore.runAction}. */
export function runAction(notification: Notification, action: NotificationAction): Promise<void> {
    return store.runAction(notification, action);
}

/** Fetches the mute rules once; a failed fetch may be retried. */
export function ensureMutesLoaded(): Promise<void> {
    return store.ensureMutesLoaded();
}

/** Mutes or unmutes one `source`/`kind` pair and saves the whole set. */
export function setMuted(source: string, kind: string, muted: boolean): Promise<void> {
    return store.setMuted(source, kind, muted);
}

/** Whether the pair is muted; `kind` defaults to the source-wide `*` rule. */
export function isMuted(source: string, kind?: string): boolean {
    return store.isMuted(source, kind);
}
