import { connection, type ConnectionState } from "@/lib/connection";
import { announceNotification, retractNotifications } from "@/lib/desktop-notifications";
import { desktopServerSocket } from "@/lib/desktop-server";
import { logger } from "@/lib/logger";
import { finishOpenTrace, openMark, startOpenTrace } from "@/lib/open-trace";
import { api, authStatus } from "@/state/auth";
import type {
    Notification,
    NotificationAction,
    NotificationListResponse,
    NotificationMute,
    ServerMessage
} from "@note/protocol";
import { NOTIFICATION_PAGE_SIZE } from "@note/protocol";
import { computed, ref, watch, type ComputedRef, type Ref } from "vue";
import { toast } from "vue-sonner";

/**
 * The notification centre's state (Note.md §9), as a module-scope singleton in the same style as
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
 */

/** The slice of `ApiClient` this store uses. */
export interface NotificationTransport {
    list(options: { limit?: number; before?: string }): Promise<NotificationListResponse>;
    markRead(request: { ids?: string[]; all?: boolean }): Promise<{ unreadCount: number }>;
    remove(id: string): Promise<{ unreadCount: number }>;
    clear(): Promise<{ unreadCount: number }>;
    listMutes(): Promise<NotificationMute[]>;
    setMutes(mutes: NotificationMute[]): Promise<NotificationMute[]>;
}

/** How the store tells the user something went wrong, or that it cannot do what was asked. */
export type NotificationNotice = (message: string, options?: { description?: string; info?: boolean }) => void;

export interface NotificationStoreOptions {
    transport: NotificationTransport;
    /** Subscribes to server frames and returns the unsubscribe. */
    subscribe?: (listener: (message: ServerMessage) => void) => () => void;
    /** Watched for reconnects: every frame missed while it was down is recovered by a refetch. */
    connectionState?: Ref<ConnectionState>;
    /**
     * Told of every other moment frames may have been missed without the window's socket closing,
     * and answered with the same refetch. In the desktop and Android apps the window's socket ends in
     * the app on loopback (ADR 0042) and stays open while the app's own socket to the server is down
     * — a laptop asleep, a phone's app frozen in the background — so a read made on another device in
     * that time never arrived, and nothing asked again. Returns the unsubscribe.
     */
    missed?: (listener: () => void) => () => void;
    /**
     * Takes the operating system's own notifications for these rows away — read or dismissed here or
     * on another device, so a toast in Windows' Action Center or a phone's shade is no longer news.
     * `"all"` is every one. Idempotent; called for rows that never had one too.
     */
    retract?: (ids: readonly string[] | "all") => void;
    /** What "open what this is about" means. The shell passes `openContainer`. */
    open?: (containerId: string) => Promise<void>;
    notice?: NotificationNotice;
    /**
     * Told about every notification that *arrives* — a new row, or one the server re-raised — so that
     * something outside the centre can say it out loud. The desktop app's native notifications are
     * the one implementation (ADR 0053); the shell passes `announceNotification`.
     *
     * Only the pushed path calls it. A refetch after a reconnect replaces the list without coming
     * through here, which is what keeps a socket that has been down for an hour from announcing every
     * row it missed as though it had just happened.
     *
     * `centreOpen` is passed rather than read, because whether the list is in front of somebody is
     * the store's own state and the decision about what to do with that belongs to the announcer.
     */
    announce?: (notification: Notification, context: { centreOpen: boolean }) => void;
    pageSize?: number;
    /**
     * Whether there is anybody to load notifications for. The centre lives beside the other global
     * dialogs, so it is mounted over the login view as well; the singleton below reads the session.
     */
    enabled?: () => boolean;
}

export interface NotificationStore {
    readonly notifications: ComputedRef<Notification[]>;
    readonly unreadCount: Ref<number>;
    readonly centreOpen: Ref<boolean>;
    /**
     * Whether the centre's next close should hand focus back to the bell. False for exactly one close:
     * the one {@link openNotification} makes, because focus then belongs to what was opened.
     */
    takeFocusBack(): boolean;
    readonly loading: Ref<boolean>;
    readonly hasMore: ComputedRef<boolean>;
    readonly mutes: Ref<NotificationMute[]>;
    ensureLoaded(): Promise<void>;
    /** Replaces the list with a freshly fetched first page. */
    refresh(): Promise<void>;
    loadMore(): Promise<void>;
    /**
     * Resolves whether the server took it. `quiet` is for a read nobody asked for in so many words —
     * the room coming on screen — whose failure is logged rather than put in front of the person.
     */
    markRead(ids: string[], options?: { quiet?: boolean }): Promise<boolean>;
    markAllRead(): Promise<void>;
    dismiss(id: string): Promise<void>;
    /** Throws the whole centre away, including the pages this tab never loaded. */
    clearAll(): Promise<void>;
    /** Opens what a notification is about, marks it read and closes the centre. */
    openNotification(notification: Notification): Promise<void>;
    /**
     * The same, by id, for something outside the shell that holds one — a click on the desktop app's
     * native notification (ADR 0053). An id this tab cannot place opens the centre instead.
     */
    activate(id: string, containerId?: string): Promise<void>;
    runAction(notification: Notification, action: NotificationAction): Promise<void>;
    ensureMutesLoaded(): Promise<void>;
    setMuted(source: string, kind: string, muted: boolean): Promise<void>;
    isMuted(source: string, kind?: string): boolean;
    /** Drops the socket listener and the reconnect watcher. Only tests ever need it. */
    dispose(): void;
}

/** The keyset the server pages by, so the local order and `nextCursor` can never disagree. */
function byNewest(a: Notification, b: Notification): number {
    return b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id);
}

export function createNotificationStore(options: NotificationStoreOptions): NotificationStore {
    const transport = options.transport;
    const pageSize = options.pageSize ?? NOTIFICATION_PAGE_SIZE;
    const enabled = options.enabled ?? (() => true);
    const notice: NotificationNotice =
        options.notice ??
        ((message, detail) => {
            const body = detail?.description ? { description: detail.description } : undefined;
            if (detail?.info === true) {
                toast.info(message, body);
            } else {
                toast.error(message, body);
            }
        });

    const items = ref<Notification[]>([]);
    const unread = ref(0);
    const centreOpen = ref(false);
    const loading = ref(false);
    /** The `createdAt` to page before; null once the end has been reached. */
    const cursor = ref<string | null>(null);
    const mutes = ref<NotificationMute[]>([]);

    let loadedOnce = false;
    let firstLoad: Promise<void> | undefined;
    /**
     * Counts the clears this window has made or been told of. A page asked for before one is a list
     * that no longer exists: answered after it, it put every cleared row back — on whichever device
     * happened to be refreshing (opening Activity, coming back from the background) when another
     * cleared, which read as "clear all does not reach my other devices".
     */
    let clears = 0;
    let mutesLoad: Promise<void> | undefined;

    // --- reading ------------------------------------------------------------------------------------

    /**
     * **One refresh at a time** (2026-11-21). A reconnect, a missed frame and the centre opening can
     * each ask in the same moment — the fourth export had fourteen list and approval reads in one
     * open — and on a phone each holds one of the six connections the window has to the app. A refresh
     * asked within a second of the one in flight is answered by it; one asked later runs once more
     * after it, so what is drawn is never much older than the ask.
     */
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

    async function refreshOnce(): Promise<void> {
        loading.value = true;
        const asked = clears;
        try {
            const page = await transport.list({ limit: pageSize });
            if (asked !== clears) {
                // Rows from before a clear, and the clear's own count stands. Loaded all the same:
                // the list is known to be empty.
                loadedOnce = true;
                return;
            }
            // Anything that arrived over the socket while this request was in flight sorts above the
            // page's newest row and would otherwise be thrown away by its own answer.
            const newest = page.items.reduce<string | undefined>(
                (top, item) => (top === undefined || item.createdAt > top ? item.createdAt : top),
                undefined
            );
            const known = new Set(page.items.map((item) => item.id));
            const pushed = items.value.filter(
                (item) => !known.has(item.id) && (newest === undefined || item.createdAt > newest)
            );
            items.value = [...page.items, ...pushed].sort(byNewest);
            cursor.value = page.nextCursor;
            unread.value = page.unreadCount;
            loadedOnce = true;
            // What was read somewhere while this window was not listening still has a toast up.
            const read = page.items.filter((item) => item.readAt !== null).map((item) => item.id);
            if (read.length > 0) {
                options.retract?.(read);
            }
        } catch (error) {
            report("Could not load your notifications", error);
        } finally {
            loading.value = false;
        }
    }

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
        void (loadedOnce ? refresh() : ensureLoaded());
    }

    watch(centreOpen, (open) => {
        if (open) {
            openedCentre();
        }
    });

    function ensureLoaded(): Promise<void> {
        if (loadedOnce || !enabled()) {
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

    async function loadMore(): Promise<void> {
        if (cursor.value === null || loading.value) {
            return;
        }
        loading.value = true;
        const asked = clears;
        try {
            const page = await transport.list({ limit: pageSize, before: cursor.value });
            if (asked !== clears) {
                return;
            }
            const known = new Set(items.value.map((item) => item.id));
            items.value = [...items.value, ...page.items.filter((item) => !known.has(item.id))].sort(byNewest);
            cursor.value = page.nextCursor;
            unread.value = page.unreadCount;
        } catch (error) {
            report("Could not load more notifications", error);
        } finally {
            loading.value = false;
        }
    }

    // --- what the socket pushes ---------------------------------------------------------------------

    /**
     * A new row, or one the server deduplicated onto an id we already hold — the emission bumped its
     * `count` and made it unread again, and it is the same row, not a second one.
     */
    function receive(notification: Notification, unreadCount: number): void {
        items.value = [...items.value.filter((item) => item.id !== notification.id), notification].sort(byNewest);
        unread.value = unreadCount;
        if (notification.readAt === null) {
            // A re-raise announces again, because that is what a re-raise *is* (§9): the same thing
            // said a second time, marked unread again. One that arrives already read is a row the
            // server is correcting, not news.
            options.announce?.(notification, { centreOpen: centreOpen.value });
        }
    }

    /** Applies a read to the rows we hold. The count always comes from the server, never from here. */
    function applyRead(ids: readonly string[], all: boolean): void {
        const wanted = new Set(ids);
        const at = new Date().toISOString();
        items.value = items.value.map((item) =>
            item.readAt !== null || (!all && !wanted.has(item.id)) ? item : { ...item, readAt: at }
        );
    }

    // --- mutations ----------------------------------------------------------------------------------

    async function markRead(ids: string[], options?: { quiet?: boolean }): Promise<boolean> {
        if (ids.length === 0) {
            return true;
        }
        const previous = items.value;
        const previousUnread = unread.value;
        // Only rows we hold *and* know to be unread may lower the badge; anything further down the
        // list than this tab has loaded is the server's answer to correct.
        const unseen = previous.filter((item) => item.readAt === null && ids.includes(item.id)).length;
        applyRead(ids, false);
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
                report("Could not mark that as read", error);
            }
            return false;
        }
    }

    async function markAllRead(): Promise<void> {
        const previous = items.value;
        const previousUnread = unread.value;
        applyRead([], true);
        unread.value = 0;
        try {
            const { unreadCount } = await transport.markRead({ all: true });
            unread.value = unreadCount;
        } catch (error) {
            items.value = previous;
            unread.value = previousUnread;
            report("Could not mark your notifications as read", error);
        }
    }

    async function dismiss(id: string): Promise<void> {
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
            report("Could not dismiss that notification", error);
        }
    }

    /**
     * "Clear all" — a delete of everything the person has, not of the rows this tab happens to hold.
     * The cursor is closed along with the list, because a `hasMore` still pointing at a page that no
     * longer exists is how an emptied centre asks the sentinel for the next one for ever.
     */
    async function clearAll(): Promise<void> {
        const previous = items.value;
        const previousUnread = unread.value;
        const previousCursor = cursor.value;
        if (previous.length === 0 && previousCursor === null) {
            return;
        }
        items.value = [];
        unread.value = 0;
        cursor.value = null;
        clears += 1;
        try {
            const { unreadCount } = await transport.clear();
            unread.value = unreadCount;
        } catch (error) {
            items.value = previous;
            unread.value = previousUnread;
            cursor.value = previousCursor;
            report("Could not clear your notifications", error);
        }
    }

    /**
     * Set while the centre is closing because a row opened something.
     *
     * Closing a popover returns focus to its trigger, and here that is the wrong place: the bell took
     * focus a moment after the opened container had been revealed, and a card the calendar had just
     * put up for the event read that as focus leaving it and shut — the popup "for a split second".
     */
    let openedSomething = false;

    function takeFocusBack(): boolean {
        const answer = !openedSomething;
        openedSomething = false;
        return answer;
    }

    async function openNotification(notification: Notification, traced = false): Promise<void> {
        void markRead([notification.id]);
        openedSomething = centreOpen.value && notification.containerId !== null;
        centreOpen.value = false;
        if (notification.containerId === null) {
            return;
        }
        if (!traced) {
            startOpenTrace("list", notification.containerId);
        }
        openMark("notification", {
            source: notification.source,
            kind: notification.kind,
            containerId: notification.containerId
        });
        await navigateTo(notification.containerId);
    }

    async function navigateTo(containerId: string): Promise<void> {
        try {
            await options.open?.(containerId);
            openMark("navigated");
        } catch (error) {
            finishOpenTrace("failed", String(error));
            // A notification outlives the thing it is about: the container may have been deleted, or
            // the grant that made it readable withdrawn. Either way this is a message, not a crash.
            report("That container is no longer available", error);
        }
    }

    /**
     * A notification clicked somewhere that is not this list — the desktop app's toast (ADR 0053).
     *
     * The row is almost always held: the toast exists because the frame that created it arrived here
     * a moment earlier. Almost, and not always — a reload, or a reconnect that trimmed the list past
     * it, and the app's collapsed "several arrived at once" toast, which carries no id on purpose. All
     * three end in the centre being opened, which is the honest answer to "show me": the list is
     * right there and the row is in it.
     */
    async function activate(id: string, containerId?: string): Promise<void> {
        startOpenTrace("system", containerId ?? "");
        const find = (): Notification | undefined => items.value.find((item) => item.id === id);
        let held = find();
        if (!held && id !== "" && containerId) {
            // The app said where it points (Android, 2026-10-15), so there is nothing the list would
            // add but a round trip — the first after the phone wakes, and the slowest step of the
            // first slow open anybody exported (4.4 s of 7.6). Opened as the row would have been;
            // the list catches up on its own.
            void markRead([id]);
            centreOpen.value = false;
            openMark("notification", { containerId, held: false });
            await navigateTo(containerId);
            return;
        }
        if (!held && id !== "" && enabled()) {
            // Worth one fetch before giving up on it: this is a person asking to be taken somewhere,
            // and the page they are asking about is the first one.
            openMark("refreshing list");
            await refresh();
            openMark("list refreshed");
            held = find();
        }
        if (held) {
            await openNotification(held, true);
            return;
        }
        finishOpenTrace("failed", "not in the list");
        centreOpen.value = true;
        await ensureLoaded();
    }

    /**
     * Runs a button on a notification.
     *
     * `open` is the only kind the shell can honour by itself, and it honours it by navigating. Every
     * other kind belongs to the plugin that emitted the notification, and the shell has no way to hand
     * it back: there is no channel from a notification action into a plugin's code, and inventing one
     * here would mean pretending the button did something. So a notification that names a container is
     * opened — the best the shell knows — and the user is told the action itself did not run.
     */
    async function runAction(notification: Notification, action: NotificationAction): Promise<void> {
        if (notification.containerId === null) {
            // Nothing to navigate to, and no way to run the plugin's own action: say so rather than
            // letting the button look like it worked.
            logger.warn(`cannot run the "${action.kind}" action of a notification about no container`);
            notice(
                action.kind === "open"
                    ? "There is nothing to open"
                    : `Only ${notification.source} can run “${action.label}”`,
                {
                    description:
                        action.kind === "open"
                            ? "This notification is about the instance rather than about a container."
                            : "This shell cannot pass an action back to the plugin that sent it.",
                    info: true
                }
            );
            void markRead([notification.id]);
            return;
        }
        if (action.kind !== "open") {
            logger.warn(`no handler for the "${action.kind}" notification action from ${notification.source}`);
            notice(`Only ${notification.source} can run “${action.label}”`, {
                description: "Opening what the notification is about instead — the shell cannot run a plugin's action.",
                info: true
            });
        }
        await openNotification(notification);
    }

    // --- mutes --------------------------------------------------------------------------------------

    function isMuted(source: string, kind = "*"): boolean {
        return mutes.value.some((mute) => mute.source === source && mute.kind === kind);
    }

    function ensureMutesLoaded(): Promise<void> {
        mutesLoad ??= transport
            .listMutes()
            .then((loaded) => {
                mutes.value = loaded;
            })
            .catch((error: unknown) => {
                mutesLoad = undefined;
                report("Could not load your notification settings", error);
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
            report("Could not save that notification setting", error);
        }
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
    const shownUnread = computed({
        get: () => (cursor.value === null ? items.value.filter((item) => item.readAt === null).length : unread.value),
        set: (value: number) => {
            unread.value = value;
        }
    });

    // --- wiring -------------------------------------------------------------------------------------

    const unsubscribe =
        options.subscribe?.((message) => {
            if (message.channel !== "notify") {
                return;
            }
            if (message.type === "notification") {
                receive(message.notification, message.unreadCount);
            } else if (message.type === "notificationsRead") {
                // Somebody read them, very probably in another tab. Same change, applied locally.
                if (message.removed === true) {
                    // Dismissed there: gone here too, rather than left behind as read.
                    const gone = new Set(message.ids);
                    items.value = items.value.filter((item) => !gone.has(item.id));
                } else {
                    applyRead(message.ids, message.all);
                }
                unread.value = message.unreadCount;
                options.retract?.(message.all ? "all" : message.ids);
            } else if (message.type === "notificationsCleared") {
                // Emptied somewhere else. There is nothing left to page to, so the cursor goes too.
                clears += 1;
                items.value = [];
                cursor.value = null;
                unread.value = message.unreadCount;
                options.retract?.("all");
            }
        }) ?? (() => {});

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
                void ensureLoaded();
            } else if (was) {
                // Signed out. The next account's notifications are not this one's.
                loadedOnce = false;
                items.value = [];
                cursor.value = null;
                unread.value = 0;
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
              if (state === "open" && previous !== "open" && loadedOnce) {
                  void refresh();
              }
          })
        : () => {};

    const stopMissing =
        options.missed?.(() => {
            if (loadedOnce && enabled()) {
                void refresh();
            }
        }) ?? (() => {});

    function report(message: string, error: unknown): void {
        logger.warn(message, error);
        notice(message, { description: error instanceof Error ? error.message : undefined });
    }

    return {
        notifications: computed(() => items.value),
        unreadCount: shownUnread,
        centreOpen,
        takeFocusBack,
        loading,
        hasMore: computed(() => cursor.value !== null),
        mutes,
        ensureLoaded,
        refresh,
        loadMore,
        markRead,
        markAllRead,
        dismiss,
        clearAll,
        openNotification,
        activate,
        runAction,
        ensureMutesLoaded,
        setMuted,
        isMuted,
        dispose(): void {
            unsubscribe();
            stopWaiting();
            stopWatching();
            stopMissing();
        }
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

export const loading: Ref<boolean> = store.loading;
export const hasMore: ComputedRef<boolean> = store.hasMore;
export const mutes: Ref<NotificationMute[]> = store.mutes;

export function ensureNotificationsLoaded(): Promise<void> {
    return store.ensureLoaded();
}

export function loadMore(): Promise<void> {
    return store.loadMore();
}

export function markRead(ids: string[], options?: { quiet?: boolean }): Promise<boolean> {
    return store.markRead(ids, options);
}

export function markAllRead(): Promise<void> {
    return store.markAllRead();
}

export function dismiss(id: string): Promise<void> {
    return store.dismiss(id);
}

export function clearAll(): Promise<void> {
    return store.clearAll();
}

/** See {@link NotificationStore.takeFocusBack}. Asked by the bell's popover as it closes. */
export function takeFocusBack(): boolean {
    return store.takeFocusBack();
}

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

export function runAction(notification: Notification, action: NotificationAction): Promise<void> {
    return store.runAction(notification, action);
}

export function ensureMutesLoaded(): Promise<void> {
    return store.ensureMutesLoaded();
}

export function setMuted(source: string, kind: string, muted: boolean): Promise<void> {
    return store.setMuted(source, kind, muted);
}

export function isMuted(source: string, kind?: string): boolean {
    return store.isMuted(source, kind);
}
