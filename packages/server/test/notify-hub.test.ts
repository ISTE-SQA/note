import type { Notification } from "@note/protocol";
import { describe, expect, it, vi } from "vitest";
import type { AuthPrincipal } from "../src/auth/principal.js";
import type { BusListener, BusMessage } from "../src/ws/bus.js";
import type { Connection, ConnectionRegistry } from "../src/ws/gateway.js";
import { NotifyHub } from "../src/ws/notify.js";

/**
 * The `notify` channel's delivery rules, which are short enough to state in one place:
 * everything the recipient has open gets the frame, a render session does not, and every other
 * instance hears about it exactly once.
 *
 * No database and no sockets: the hub's whole job is addressing, so what it is given is faked and
 * what it does with it is the assertion.
 */

const notification: Notification = {
    id: "019f0000-0000-7000-8000-000000000001",
    source: "dev.note.mail",
    kind: "mail.received",
    containerId: "019f0000-0000-7000-8000-0000000000ff",
    title: "3 new messages",
    body: null,
    actions: [],
    count: 1,
    readAt: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
};

interface FakeConnection {
    sent: unknown[];
    principal: AuthPrincipal;
}

function connection(userId: string, scope?: { containerId: string }): FakeConnection & Connection {
    const sent: unknown[] = [];
    return {
        sent,
        principal: { userId, role: "member", familyId: "f", ...(scope && { scope }) },
        sendRaw(message: unknown) {
            sent.push(message);
        }
    } as unknown as FakeConnection & Connection;
}

function registry(connections: Record<string, Connection[]>): ConnectionRegistry {
    return {
        forUser: (userId: string) => connections[userId] ?? []
    } as unknown as ConnectionRegistry;
}

class FakeBus {
    readonly instanceId = "instance-under-test";
    readonly published: BusMessage[] = [];
    private listener: BusListener | undefined;

    publish(topic: string, header: Record<string, unknown>): void {
        this.published.push({ origin: this.instanceId, topic, header });
    }

    subscribe(listener: BusListener): () => void {
        this.listener = listener;
        return () => {
            this.listener = undefined;
        };
    }

    /** Plays a message in as if another instance had published it. */
    arrive(message: BusMessage): void {
        this.listener?.(message);
    }

    async close(): Promise<void> {
        this.listener = undefined;
    }
}

describe("the notify hub", () => {
    it("delivers to every socket the recipient has open, and to nobody else's", () => {
        const mine = [connection("user-1"), connection("user-1")];
        const theirs = [connection("user-2")];
        const bus = new FakeBus();
        const hub = new NotifyHub(registry({ "user-1": mine, "user-2": theirs }), bus);

        hub.announce({ userId: "user-1", notification, unreadCount: 4 });

        for (const socket of mine) {
            expect(socket.sent).toEqual([{ channel: "notify", type: "notification", notification, unreadCount: 4 }]);
        }
        expect(theirs[0]!.sent).toEqual([]);
    });

    /**
     * A render token drives a headless browser that is photographing one container (ADR 0006). A
     * notification pushed into that page would land in the exported PDF, which is the one place a
     * person's private list of things has no business appearing.
     */
    it("skips a scoped render session", () => {
        const socket = connection("user-1", { containerId: "019f0000-0000-7000-8000-0000000000ff" });
        const hub = new NotifyHub(registry({ "user-1": [socket] }), new FakeBus());

        hub.announce({ userId: "user-1", notification, unreadCount: 1 });
        hub.announceRead({ userId: "user-1", ids: [notification.id], all: false, unreadCount: 0 });
        hub.announceCleared("user-1");

        expect(socket.sent).toEqual([]);
    });

    it("tells the other instances once, with the recipient named", () => {
        const bus = new FakeBus();
        const hub = new NotifyHub(registry({}), bus);

        hub.announce({ userId: "user-1", notification, unreadCount: 2 });
        hub.announceRead({ userId: "user-1", ids: [], all: true, unreadCount: 0 });
        hub.announceCleared("user-1");

        expect(bus.published.map((message) => message.topic)).toEqual(["notify.new", "notify.read", "notify.cleared"]);
        expect(bus.published[0]!.header.userId).toBe("user-1");
        expect(bus.published[1]!.header.frame).toEqual({
            channel: "notify",
            type: "notificationsRead",
            ids: [],
            all: true,
            unreadCount: 0
        });
        // No ids: a second tab cannot apply a clear row by row, because half its list may never have
        // been loaded. The only honest instruction is "drop what you hold".
        expect(bus.published[2]!.header.frame).toEqual({
            channel: "notify",
            type: "notificationsCleared",
            unreadCount: 0
        });
    });

    it("delivers what another instance published, without republishing it", () => {
        const socket = connection("user-1");
        const bus = new FakeBus();
        const hub = new NotifyHub(registry({ "user-1": [socket] }), bus);
        hub.start();

        const frame = { channel: "notify", type: "notification", notification, unreadCount: 9 };
        bus.arrive({ origin: "some-other-instance", topic: "notify.new", header: { userId: "user-1", frame } });

        expect(socket.sent).toEqual([frame]);
        // Re-publishing what arrived is how a two-instance deployment turns one notification into an
        // infinite loop, so the hub never does.
        expect(bus.published).toEqual([]);
    });

    it("ignores traffic on other topics", () => {
        const socket = connection("user-1");
        const bus = new FakeBus();
        const hub = new NotifyHub(registry({ "user-1": [socket] }), bus);
        hub.start();

        bus.arrive({
            origin: "some-other-instance",
            topic: "sync.update",
            header: { containerId: "019f0000-0000-7000-8000-0000000000ff" }
        });

        expect(socket.sent).toEqual([]);
    });

    /**
     * A launch read that moved (ADR 0135). A saved workspace is written on a debounce while somebody
     * drags a splitter, so a frame per write would be a re-read per write in every window they have
     * open. One frame, after the burst, to all of them and to the other instances.
     */
    it("says a launch read moved once per burst, to every window and every instance", () => {
        vi.useFakeTimers();
        try {
            const mine = [connection("user-1"), connection("user-1")];
            const bus = new FakeBus();
            const hub = new NotifyHub(registry({ "user-1": mine }), bus);

            for (let write = 0; write < 5; write++) {
                hub.readChanged("user-1", "viewGroups");
                vi.advanceTimersByTime(200);
            }
            hub.readChanged("user-1", "plugins");
            expect(mine[0]!.sent).toEqual([]);

            vi.advanceTimersByTime(1000);
            const frames = [
                { channel: "notify", type: "readChanged", read: "viewGroups" },
                { channel: "notify", type: "readChanged", read: "plugins" }
            ];
            for (const socket of mine) {
                expect(socket.sent).toEqual(frames);
            }
            expect(bus.published.map((message) => message.header)).toEqual(
                frames.map((frame) => ({ userId: "user-1", frame }))
            );
        } finally {
            vi.useRealTimers();
        }
    });

    /** Mutes set in one window reach the others (2026-12-14): the last set of a burst, once. */
    it("says a person's mutes changed once per burst, with the set the last write left", () => {
        vi.useFakeTimers();
        try {
            const mine = [connection("user-1"), connection("user-1", { containerId: "c" })];
            const bus = new FakeBus();
            const hub = new NotifyHub(registry({ "user-1": mine }), bus);

            hub.mutesChanged("user-1", [{ source: "a", kind: "*" }]);
            vi.advanceTimersByTime(300);
            hub.mutesChanged("user-1", [
                { source: "a", kind: "*" },
                { source: "b", kind: "*" }
            ]);
            vi.advanceTimersByTime(1000);

            const frame = {
                channel: "notify",
                type: "notificationMutesChanged",
                mutes: [
                    { source: "a", kind: "*" },
                    { source: "b", kind: "*" }
                ]
            };
            expect(mine[0]!.sent).toEqual([frame]);
            expect(mine[1]!.sent).toEqual([]);
            expect(bus.published).toEqual([
                { origin: bus.instanceId, topic: "notify.mutesChanged", header: { userId: "user-1", frame } }
            ]);

            // And what another instance published is delivered here.
            bus.arrive({ origin: "other", topic: "notify.mutesChanged", header: { userId: "user-1", frame } });
            expect(mine[0]!.sent).toHaveLength(1);
            hub.start();
            bus.arrive({ origin: "other", topic: "notify.mutesChanged", header: { userId: "user-1", frame } });
            expect(mine[0]!.sent).toEqual([frame, frame]);
        } finally {
            vi.useRealTimers();
        }
    });

    it("says a blob's safety changed to the person's windows at once", () => {
        const mine = [connection("user-1")];
        const bus = new FakeBus();
        const hub = new NotifyHub(registry({ "user-1": mine }), bus);

        hub.blobSafetyChanged("user-1", "019f0000-0000-7000-8000-0000000000b1", "safe");

        const frame = {
            channel: "notify",
            type: "blobSafetyChanged",
            blobId: "019f0000-0000-7000-8000-0000000000b1",
            safety: "safe"
        };
        expect(mine[0]!.sent).toEqual([frame]);
        // The person's own frame, and the one each instance resolves for the file's other readers.
        expect(bus.published.map((message) => message.topic)).toEqual([
            "notify.blobSafetyChanged",
            "notify.blobSafetyReaders"
        ]);
    });
});
