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

/** What a store is built from: its transport, and every connection to the world outside it. */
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

/** One notification centre's state and the operations on it; see the module comment. */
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

/**
 * The state every part of one store shares: its refs, its options, and the two counters more than one
 * part reads and writes. The parts below are closures over one of these, so the store is still one set
 * of refs however it is cut up.
 */
interface StoreCore {
    readonly options: NotificationStoreOptions;
    readonly transport: NotificationTransport;
    readonly pageSize: number;
    readonly enabled: () => boolean;
    readonly notice: NotificationNotice;
    readonly items: Ref<Notification[]>;
    readonly unread: Ref<number>;
    readonly centreOpen: Ref<boolean>;
    readonly loading: Ref<boolean>;
    /** The `createdAt` to page before; null once the end has been reached. */
    readonly cursor: Ref<string | null>;
    readonly mutes: Ref<NotificationMute[]>;
    loadedOnce: boolean;
    /**
     * Counts the clears this window has made or been told of. A page asked for before one is a list
     * that no longer exists: answered after it, it put every cleared row back — on whichever device
     * happened to be refreshing (opening Activity, coming back from the background) when another
     * cleared, which read as "clear all does not reach my other devices".
     */
    clears: number;
    /** Logs a failure and puts it in front of the person. */
    report(message: string, error: unknown): void;
}

/** The toast the store falls back on when the caller passes no `notice`. */
function toastNotice(message: string, detail?: { description?: string; info?: boolean }): void {
    const body = detail?.description ? { description: detail.description } : undefined;
    if (detail?.info === true) {
        toast.info(message, body);
    } else {
        toast.error(message, body);
    }
}

/** Resolves the options' defaults and creates the store's refs, in the order the store always had them. */
function createCore(options: NotificationStoreOptions): StoreCore {
    const notice: NotificationNotice = options.notice ?? toastNotice;
    return {
        options,
        transport: options.transport,
        pageSize: options.pageSize ?? NOTIFICATION_PAGE_SIZE,
        enabled: options.enabled ?? (() => true),
        notice,
        items: ref<Notification[]>([]),
        unread: ref(0),
        centreOpen: ref(false),
        loading: ref(false),
        cursor: ref<string | null>(null),
        mutes: ref<NotificationMute[]>([]),
        loadedOnce: false,
        clears: 0,
        report(message: string, error: unknown): void {
            logger.warn(message, error);
            notice(message, { description: error instanceof Error ? error.message : undefined });
        }
    };
}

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

/** Applies a read to the rows we hold. The count always comes from the server, never from here. */
function applyRead(core: StoreCore, ids: readonly string[], all: boolean): void {
    const wanted = new Set(ids);
    const at = new Date().toISOString();
    core.items.value = core.items.value.map((item) =>
        item.readAt !== null || (!all && !wanted.has(item.id)) ? item : { ...item, readAt: at }
    );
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

type Reading = Pick<NotificationStore, "refresh" | "ensureLoaded" | "loadMore">;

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
function createReading(core: StoreCore): Reading {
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

type Mutations = Pick<NotificationStore, "markRead" | "markAllRead" | "dismiss" | "clearAll">;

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
function createMutations(core: StoreCore): Mutations {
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

type Opening = Pick<NotificationStore, "takeFocusBack" | "openNotification" | "activate" | "runAction">;

/** What the opening steps share: the store, its reads, its `markRead`, and the one flag they keep. */
interface OpeningState {
    readonly core: StoreCore;
    readonly reading: Reading;
    readonly markRead: Mutations["markRead"];
    /**
     * Set while the centre is closing because a row opened something.
     *
     * Closing a popover returns focus to its trigger, and here that is the wrong place: the bell took
     * focus a moment after the opened container had been revealed, and a card the calendar had just
     * put up for the event read that as focus leaving it and shut — the popup "for a split second".
     */
    openedSomething: boolean;
}

/**
 * Opens what a notification is about, marks it read and closes the centre. `traced` when the open
 * trace is already running.
 */
async function openRow(state: OpeningState, notification: Notification, traced = false): Promise<void> {
    const { centreOpen } = state.core;
    void state.markRead([notification.id]);
    state.openedSomething = centreOpen.value && notification.containerId !== null;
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
    await navigateTo(state.core, notification.containerId);
}

/** Asks the store's `open` for the container; a failure ends the open trace and is reported. */
async function navigateTo(core: StoreCore, containerId: string): Promise<void> {
    try {
        await core.options.open?.(containerId);
        openMark("navigated");
    } catch (error) {
        finishOpenTrace("failed", String(error));
        // A notification outlives the thing it is about: the container may have been deleted, or
        // the grant that made it readable withdrawn. Either way this is a message, not a crash.
        core.report("That container is no longer available", error);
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
async function activateById(state: OpeningState, id: string, containerId?: string): Promise<void> {
    const { core, reading, markRead } = state;
    const { items, centreOpen, enabled } = core;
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
        await navigateTo(core, containerId);
        return;
    }
    if (!held && id !== "" && enabled()) {
        // Worth one fetch before giving up on it: this is a person asking to be taken somewhere,
        // and the page they are asking about is the first one.
        openMark("refreshing list");
        await reading.refresh();
        openMark("list refreshed");
        held = find();
    }
    if (held) {
        await openRow(state, held, true);
        return;
    }
    finishOpenTrace("failed", "not in the list");
    centreOpen.value = true;
    await reading.ensureLoaded();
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
async function runRowAction(
    state: OpeningState,
    notification: Notification,
    action: NotificationAction
): Promise<void> {
    const { core, markRead } = state;
    if (notification.containerId === null) {
        // Nothing to navigate to, and no way to run the plugin's own action: say so rather than
        // letting the button look like it worked.
        logger.warn(`cannot run the "${action.kind}" action of a notification about no container`);
        noticeNothingToOpen(core.notice, notification, action);
        void markRead([notification.id]);
        return;
    }
    if (action.kind !== "open") {
        logger.warn(`no handler for the "${action.kind}" notification action from ${notification.source}`);
        core.notice(`Only ${notification.source} can run “${action.label}”`, {
            description: "Opening what the notification is about instead — the shell cannot run a plugin's action.",
            info: true
        });
    }
    await openRow(state, notification);
}

/** Everything that takes the person somewhere: a row clicked here, a toast clicked elsewhere, a button. */
function createOpening(core: StoreCore, reading: Reading, markRead: Mutations["markRead"]): Opening {
    const state: OpeningState = { core, reading, markRead, openedSomething: false };

    function takeFocusBack(): boolean {
        const answer = !state.openedSomething;
        state.openedSomething = false;
        return answer;
    }

    return {
        takeFocusBack,
        openNotification: (notification: Notification, traced = false) => openRow(state, notification, traced),
        activate: (id: string, containerId?: string) => activateById(state, id, containerId),
        runAction: (notification: Notification, action: NotificationAction) => runRowAction(state, notification, action)
    };
}

/** What {@link NotificationStore.runAction} says about a notification that names no container. */
function noticeNothingToOpen(notice: NotificationNotice, notification: Notification, action: NotificationAction): void {
    notice(
        action.kind === "open" ? "There is nothing to open" : `Only ${notification.source} can run “${action.label}”`,
        {
            description:
                action.kind === "open"
                    ? "This notification is about the instance rather than about a container."
                    : "This shell cannot pass an action back to the plugin that sent it.",
            info: true
        }
    );
}

type Muting = Pick<NotificationStore, "isMuted" | "ensureMutesLoaded" | "setMuted">;

/** The mute rules the settings dialog edits. */
function createMuting(core: StoreCore): Muting {
    const { transport, mutes } = core;
    let mutesLoad: Promise<void> | undefined;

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

    return { isMuted, ensureMutesLoaded, setMuted };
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
        // A re-raise announces again, because that is what a re-raise *is* (§9): the same thing
        // said a second time, marked unread again. One that arrives already read is a row the
        // server is correcting, not news.
        core.options.announce?.(notification, { centreOpen: core.centreOpen.value });
    }
}

/**
 * Connects the store to its socket, the session and the reconnect signals, in that order, and
 * returns what undoes all of it.
 */
function wireStore(core: StoreCore, reading: Reading): () => void {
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
              if (state === "open" && previous !== "open" && core.loadedOnce) {
                  void reading.refresh();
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
    const dispose = wireStore(core, reading);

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
