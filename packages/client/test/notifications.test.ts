import type { ConnectionState } from "@/lib/connection";
import { createNotificationStore, type NotificationStore, type NotificationTransport } from "@/state/notifications";
import type { Notification, NotificationListResponse, NotificationMute, ServerMessage } from "@note/protocol";
import { nextTick, ref, type Ref } from "vue";
import { beforeEach, describe, expect, it } from "vitest";

/**
 * The notification centre's state (Note.md §9). What is worth testing here is not that the API
 * returns rows — the server suite owns that — but the three things the centre gets wrong if nobody
 * looks: the badge, which is pushed and authoritative; deduplication, where a re-raised notification
 * arrives with an id this tab already holds and must not become a second row; and the recovery paths,
 * where a second tab reads something or the socket comes back after missing every frame.
 *
 * The store is exercised through its factory rather than through the module's singleton, which is
 * wired to the real API, the real socket and the router.
 */

const containerId = "01912f00-0000-7000-8000-000000000001";
const first = "01912f00-0000-7000-8000-0000000000a1";
const second = "01912f00-0000-7000-8000-0000000000a2";

function note(overrides: Partial<Notification> = {}): Notification {
    return {
        id: first,
        source: "mail",
        kind: "mail.received",
        containerId,
        title: "New mail from Ada",
        body: "About the analytical engine",
        icon: null,
        color: null,
        actions: [{ id: "open", label: "Open", kind: "open" }],
        count: 1,
        readAt: null,
        createdAt: "2026-08-12T10:00:00.000Z",
        updatedAt: "2026-08-12T10:00:00.000Z",
        ...overrides
    };
}

function page(items: Notification[], unreadCount: number, nextCursor: string | null = null): NotificationListResponse {
    return { items, unreadCount, nextCursor };
}

interface Deferred<T> {
    promise: Promise<T>;
    settle(value: T): Promise<void>;
}

function deferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
        resolve = done;
    });
    return {
        promise,
        settle(value: T): Promise<void> {
            resolve(value);
            return promise.then(() => nextTick());
        }
    };
}

/** A transport whose answers the test hands out, in the style of `blobs.test.ts`. */
class FakeApi implements NotificationTransport {
    readonly listCalls: { limit?: number; before?: string }[] = [];
    readonly readCalls: { ids?: string[]; all?: boolean }[] = [];
    readonly removeCalls: string[] = [];
    clearCalls = 0;
    readonly muteWrites: NotificationMute[][] = [];

    /** Answers for `list`, consumed in order; the last one repeats. */
    pages: NotificationListResponse[] = [page([], 0)];
    /** What `markRead` and `remove` answer with, unless {@link answer} is replaced. */
    unreadCount = 0;
    mutes: NotificationMute[] = [];
    /** Swapped in to hold a call open, or to fail it. */
    answer: () => Promise<{ unreadCount: number }> = async () => ({ unreadCount: this.unreadCount });

    async list(options: { limit?: number; before?: string }): Promise<NotificationListResponse> {
        this.listCalls.push(options);
        return this.pages.length > 1 ? this.pages.shift()! : this.pages[0]!;
    }

    markRead(request: { ids?: string[]; all?: boolean }): Promise<{ unreadCount: number }> {
        this.readCalls.push(request);
        return this.answer();
    }

    remove(id: string): Promise<{ unreadCount: number }> {
        this.removeCalls.push(id);
        return this.answer();
    }

    clear(): Promise<{ unreadCount: number }> {
        this.clearCalls += 1;
        return this.answer();
    }

    async listMutes(): Promise<NotificationMute[]> {
        return this.mutes;
    }

    async setMutes(mutes: NotificationMute[]): Promise<NotificationMute[]> {
        this.muteWrites.push(mutes);
        this.mutes = mutes;
        return mutes;
    }
}

let api: FakeApi;
let store: NotificationStore;
let push: (message: ServerMessage) => void;
let connectionState: Ref<ConnectionState>;
let opened: string[];
let notices: string[];
let openFails: boolean;

beforeEach(() => {
    api = new FakeApi();
    connectionState = ref<ConnectionState>("open");
    opened = [];
    notices = [];
    openFails = false;
    let listener: (message: ServerMessage) => void = () => {};
    push = (message) => listener(message);
    store = createNotificationStore({
        transport: api,
        subscribe: (fn) => {
            listener = fn;
            return () => {
                listener = () => {};
            };
        },
        connectionState,
        async open(id: string) {
            if (openFails) {
                throw new Error("403 Forbidden");
            }
            opened.push(id);
        },
        notice: (message) => notices.push(message)
    });
});

function notification(unreadCount: number, overrides: Partial<Notification> = {}): ServerMessage {
    return { channel: "notify", type: "notification", notification: note(overrides), unreadCount };
}

describe("loading", () => {
    it("takes the list and the badge from the first page, and loads it once", async () => {
        api.pages = [page([note(), note({ id: second, createdAt: "2026-08-12T11:00:00.000Z" })], 2, null)];

        await store.ensureLoaded();
        await store.ensureLoaded();

        expect(api.listCalls).toHaveLength(1);
        // Newest first, on the keyset the server pages by.
        expect(store.notifications.value.map((item) => item.id)).toEqual([second, first]);
        expect(store.unreadCount.value).toBe(2);
        expect(store.hasMore.value).toBe(false);
    });

    it("pages before the cursor the server handed back", async () => {
        api.pages = [
            page([note({ id: second, createdAt: "2026-08-12T11:00:00.000Z" })], 2, "2026-08-12T11:00:00.000Z"),
            page([note()], 2, null)
        ];

        await store.ensureLoaded();
        expect(store.hasMore.value).toBe(true);
        await store.loadMore();

        expect(api.listCalls[1]).toMatchObject({ before: "2026-08-12T11:00:00.000Z" });
        expect(store.notifications.value.map((item) => item.id)).toEqual([second, first]);
        expect(store.hasMore.value).toBe(false);
    });
});

describe("what the socket pushes", () => {
    it("lands a new notification and takes the badge from the frame", async () => {
        api.pages = [page([], 0)];
        await store.ensureLoaded();

        push(notification(1));

        expect(store.notifications.value).toHaveLength(1);
        expect(store.notifications.value[0]!.title).toBe("New mail from Ada");
        // The frame's count, not one we counted ourselves: rows below the loaded page also count.
        expect(store.unreadCount.value).toBe(1);
    });

    it("replaces a row it already holds rather than showing it twice", async () => {
        api.pages = [page([note({ readAt: "2026-08-12T10:30:00.000Z" })], 0)];
        await store.ensureLoaded();

        // The server deduplicated a second emission onto the same row: same id, bumped count, unread
        // again, new text.
        push(notification(1, { count: 2, title: "2 new mails from Ada", updatedAt: "2026-08-12T12:00:00.000Z" }));

        expect(store.notifications.value).toHaveLength(1);
        expect(store.notifications.value[0]).toMatchObject({ id: first, count: 2, title: "2 new mails from Ada" });
        expect(store.notifications.value[0]!.readAt).toBeNull();
        expect(store.unreadCount.value).toBe(1);
    });

    it("follows a read that happened in another tab", async () => {
        api.pages = [page([note(), note({ id: second, createdAt: "2026-08-12T11:00:00.000Z" })], 2)];
        await store.ensureLoaded();

        push({ channel: "notify", type: "notificationsRead", ids: [], all: true, unreadCount: 0 });

        expect(store.notifications.value.every((item) => item.readAt !== null)).toBe(true);
        expect(store.unreadCount.value).toBe(0);
    });

    it("follows a read of named notifications only", async () => {
        api.pages = [page([note(), note({ id: second, createdAt: "2026-08-12T11:00:00.000Z" })], 2)];
        await store.ensureLoaded();

        push({ channel: "notify", type: "notificationsRead", ids: [second], all: false, unreadCount: 1 });

        expect(store.notifications.value.find((item) => item.id === second)!.readAt).not.toBeNull();
        expect(store.notifications.value.find((item) => item.id === first)!.readAt).toBeNull();
        expect(store.unreadCount.value).toBe(1);
    });
});

describe("marking read", () => {
    it("drops the badge before the server answers, then takes the server's number", async () => {
        api.pages = [page([note(), note({ id: second, createdAt: "2026-08-12T11:00:00.000Z" })], 2)];
        await store.ensureLoaded();

        const gate = deferred<{ unreadCount: number }>();
        api.answer = () => gate.promise;
        const done = store.markRead([first]);

        // Optimistic: the row is read and the badge has moved while the request is still in flight.
        expect(store.notifications.value.find((item) => item.id === first)!.readAt).not.toBeNull();
        expect(store.unreadCount.value).toBe(1);

        // The server knows better — something else was read in the meantime.
        await gate.settle({ unreadCount: 0 });
        await done;
        expect(store.unreadCount.value).toBe(0);
        expect(api.readCalls).toEqual([{ ids: [first] }]);
    });

    it("counts only the rows it holds and knows to be unread", async () => {
        api.pages = [page([note({ readAt: "2026-08-12T10:30:00.000Z" })], 5)];
        await store.ensureLoaded();
        api.answer = async () => ({ unreadCount: 5 });

        await store.markRead([first]);

        expect(store.unreadCount.value).toBe(5);
    });

    it("puts the list back when the call fails", async () => {
        api.pages = [page([note()], 1)];
        await store.ensureLoaded();
        api.answer = () => Promise.reject(new Error("500"));

        await store.markRead([first]);

        expect(store.notifications.value[0]!.readAt).toBeNull();
        expect(store.unreadCount.value).toBe(1);
        expect(notices).toHaveLength(1);
    });

    it("marks everything read in one call", async () => {
        api.pages = [page([note(), note({ id: second, createdAt: "2026-08-12T11:00:00.000Z" })], 2)];
        await store.ensureLoaded();

        await store.markAllRead();

        expect(api.readCalls).toEqual([{ all: true }]);
        expect(store.notifications.value.every((item) => item.readAt !== null)).toBe(true);
        expect(store.unreadCount.value).toBe(0);
    });
});

describe("dismissing", () => {
    it("removes the row and reconciles the badge", async () => {
        api.pages = [page([note()], 1)];
        await store.ensureLoaded();
        api.answer = async () => ({ unreadCount: 0 });

        await store.dismiss(first);

        expect(api.removeCalls).toEqual([first]);
        expect(store.notifications.value).toEqual([]);
        expect(store.unreadCount.value).toBe(0);
    });

    it("puts the row back when the call fails", async () => {
        api.pages = [page([note()], 1)];
        await store.ensureLoaded();
        api.answer = () => Promise.reject(new Error("500"));

        await store.dismiss(first);

        expect(store.notifications.value).toHaveLength(1);
        expect(store.unreadCount.value).toBe(1);
    });
});

describe("clearing", () => {
    it("empties the list, the badge and the cursor in one call", async () => {
        api.pages = [page([note()], 1, "2026-08-12T10:00:00.000Z")];
        await store.ensureLoaded();
        expect(store.hasMore.value).toBe(true);

        await store.clearAll();

        expect(api.clearCalls).toBe(1);
        expect(store.notifications.value).toEqual([]);
        expect(store.unreadCount.value).toBe(0);
        // The cursor matters as much as the list: a `hasMore` left pointing at a page that no longer
        // exists is a sentinel asking for the next one for ever.
        expect(store.hasMore.value).toBe(false);
    });

    it("puts everything back when the call fails", async () => {
        api.pages = [page([note()], 1, "2026-08-12T10:00:00.000Z")];
        await store.ensureLoaded();
        api.answer = () => Promise.reject(new Error("500"));

        await store.clearAll();

        expect(store.notifications.value).toHaveLength(1);
        expect(store.unreadCount.value).toBe(1);
        expect(store.hasMore.value).toBe(true);
    });

    it("says nothing to the server when there is nothing to clear", async () => {
        await store.ensureLoaded();

        await store.clearAll();

        expect(api.clearCalls).toBe(0);
    });

    it("follows a clear that happened in another tab", async () => {
        api.pages = [page([note()], 1, "2026-08-12T10:00:00.000Z")];
        await store.ensureLoaded();

        push({ channel: "notify", type: "notificationsCleared", unreadCount: 0 });

        expect(store.notifications.value).toEqual([]);
        expect(store.unreadCount.value).toBe(0);
        expect(store.hasMore.value).toBe(false);
    });
});

describe("acting on one", () => {
    it("opens what it is about, marks it read and closes the centre", async () => {
        api.pages = [page([note()], 1)];
        await store.ensureLoaded();
        store.centreOpen.value = true;

        await store.runAction(note(), { id: "open", label: "Open", kind: "open" });

        expect(opened).toEqual([containerId]);
        expect(store.centreOpen.value).toBe(false);
        expect(api.readCalls).toEqual([{ ids: [first] }]);
    });

    it("says so rather than pretending when the action belongs to the plugin", async () => {
        api.pages = [page([note()], 1)];
        await store.ensureLoaded();

        await store.runAction(note(), { id: "archive", label: "Archive", kind: "mail.archive" });

        // The best the shell can do is open the container; the button itself did not run, and the
        // user is told as much.
        expect(notices).toHaveLength(1);
        expect(opened).toEqual([containerId]);
    });

    it("has nothing to open for a notification about the instance", async () => {
        await store.runAction(note({ containerId: null }), { id: "open", label: "Open", kind: "open" });

        expect(opened).toEqual([]);
        expect(notices).toHaveLength(1);
    });

    it("reports a container the user can no longer read instead of throwing", async () => {
        openFails = true;

        await expect(store.openNotification(note())).resolves.toBeUndefined();

        expect(notices).toHaveLength(1);
        expect(opened).toEqual([]);
    });
});

describe("reconnecting", () => {
    it("refetches the first page, because every frame in between was missed", async () => {
        api.pages = [page([note()], 1)];
        await store.ensureLoaded();
        expect(api.listCalls).toHaveLength(1);

        api.pages = [page([note({ id: second, createdAt: "2026-08-12T12:00:00.000Z" })], 3)];
        connectionState.value = "reconnecting";
        await nextTick();
        connectionState.value = "open";
        await nextTick();
        await nextTick();

        expect(api.listCalls).toHaveLength(2);
        expect(store.notifications.value.map((item) => item.id)).toEqual([second]);
        expect(store.unreadCount.value).toBe(3);
    });

    it("does not fetch for a socket that opens before anything asked for the list", async () => {
        connectionState.value = "reconnecting";
        await nextTick();
        connectionState.value = "open";
        await nextTick();

        expect(api.listCalls).toHaveLength(0);
    });
});

describe("mutes", () => {
    it("loads them once", async () => {
        api.mutes = [{ source: "mail", kind: "*" }];

        await store.ensureMutesLoaded();
        await store.ensureMutesLoaded();

        expect(store.mutes.value).toEqual([{ source: "mail", kind: "*" }]);
        expect(store.isMuted("mail")).toBe(true);
        expect(store.isMuted("calendar")).toBe(false);
    });

    it("writes the whole set, adding and removing one rule at a time", async () => {
        await store.ensureMutesLoaded();

        await store.setMuted("mail", "*", true);
        await store.setMuted("calendar", "event.starting", true);
        expect(api.muteWrites[1]).toEqual([
            { source: "mail", kind: "*" },
            { source: "calendar", kind: "event.starting" }
        ]);

        await store.setMuted("mail", "*", false);
        expect(store.mutes.value).toEqual([{ source: "calendar", kind: "event.starting" }]);
        expect(store.isMuted("mail")).toBe(false);
    });

    it("says nothing to the server when the rule is already what was asked for", async () => {
        api.mutes = [{ source: "mail", kind: "*" }];
        await store.ensureMutesLoaded();

        await store.setMuted("mail", "*", true);

        expect(api.muteWrites).toHaveLength(0);
    });
});
