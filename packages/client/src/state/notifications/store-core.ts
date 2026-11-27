/**
 * What a notification store is made of: its public contract (the transport, the options, the store),
 * and the core every part of it shares — one set of refs, the options' defaults resolved, and the two
 * helpers more than one part applies to the rows (the server's order, a read applied locally).
 */
import type { ConnectionState } from "@/lib/connection";
import { logger } from "@/lib/logger";
import type {
    Notification,
    NotificationAction,
    NotificationListResponse,
    NotificationMute,
    ServerMessage
} from "@note/protocol";
import { NOTIFICATION_PAGE_SIZE } from "@note/protocol";
import { ref, type ComputedRef, type Ref } from "vue";
import { toast } from "vue-sonner";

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
    /**
     * Told the container of every notification that arrives unread, to make it ready before it is
     * opened (`notifications/prefetch.ts`). Best effort; the store does not wait for it.
     */
    prefetch?: (containerId: string) => void;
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
export function byNewest(a: Notification, b: Notification): number {
    return b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id);
}

/**
 * The state every part of one store shares: its refs, its options, and the two counters more than one
 * part reads and writes. The parts below are closures over one of these, so the store is still one set
 * of refs however it is cut up.
 */
export interface StoreCore {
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
export function createCore(options: NotificationStoreOptions): StoreCore {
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

/** Applies a read to the rows we hold. The count always comes from the server, never from here. */
export function applyRead(core: StoreCore, ids: readonly string[], all: boolean): void {
    const wanted = new Set(ids);
    const at = new Date().toISOString();
    core.items.value = core.items.value.map((item) =>
        item.readAt !== null || (!all && !wanted.has(item.id)) ? item : { ...item, readAt: at }
    );
}
