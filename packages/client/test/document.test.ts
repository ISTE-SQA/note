import { DocumentStore, type DocumentTransport } from "@/lib/document";
import type { ConnectionState } from "@/lib/connection";
import {
    decodeBinaryFrame,
    encodeVersion,
    serverWriteOrigin,
    type BinaryFrame,
    type BinaryHeader,
    type ClientMessage,
    type ServerMessage
} from "@note/protocol";
import { incomingWrite } from "@note/editor-document/undo";
import { LoroDoc } from "loro-crdt";
import { ref, type Ref } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Who is signed in, for the one question this store asks about a frame: was that assistant mine?
 *
 * The rest of the module is left alone — `lib/connection` is built from its API client, and a bare
 * stub here takes the socket out with it.
 */
vi.mock("@/state/auth", async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    currentUser: { value: { id: "me" } }
}));

/**
 * The client's CRDT transport, driven through a fake socket. What is worth testing here is not that
 * Loro converges — it does, and the server suite proves the wire format — but the bookkeeping around
 * it: one subscription per container however many plugins want it, one frame per burst of keystrokes,
 * and nothing that arrived from the server ever going back out.
 */

const containerId = "01912f00-0000-7000-8000-000000000001";
const otherId = "01912f00-0000-7000-8000-000000000002";

class FakeTransport implements DocumentTransport {
    readonly clientId = "this-tab";
    readonly state: Ref<ConnectionState> = ref<ConnectionState>("open");
    readonly sent: ClientMessage[] = [];
    readonly binary: BinaryFrame[] = [];

    private readonly listeners = new Set<(message: ServerMessage) => void>();
    private readonly binaryListeners = new Set<(frame: BinaryFrame) => void>();

    on(listener: (message: ServerMessage) => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    onBinary(listener: (frame: BinaryFrame) => void): () => void {
        this.binaryListeners.add(listener);
        return () => this.binaryListeners.delete(listener);
    }

    send(message: ClientMessage): void {
        this.sent.push(message);
    }

    sendBinary(frame: Uint8Array): void {
        this.binary.push(decodeBinaryFrame(frame)!);
    }

    deliver(message: ServerMessage): void {
        for (const listener of [...this.listeners]) {
            listener(message);
        }
    }

    deliverBinary(header: BinaryHeader, payload: Uint8Array): void {
        for (const listener of [...this.binaryListeners]) {
            listener({ header, payload });
        }
    }

    /** The `subscribed` answer the real server sends, carrying its version vector. */
    acknowledge(id: string, server = new LoroDoc()): void {
        this.deliver({
            channel: "sync",
            type: "subscribed",
            containerId: id,
            kind: "content",
            permission: "admin",
            version: encodeVersion(server.oplogVersion().encode())
        });
    }

    subscribes(id: string): ClientMessage[] {
        return this.sent.filter(
            (message) => message.channel === "sync" && message.type === "subscribe" && message.containerId === id
        );
    }

    updates(): BinaryFrame[] {
        return this.binary.filter((frame) => frame.header.type === "update");
    }
}

let transport: FakeTransport;
let store: DocumentStore;

beforeEach(() => {
    vi.useFakeTimers();
    transport = new FakeTransport();
    store = new DocumentStore(transport);
});

afterEach(() => {
    vi.useRealTimers();
});

/** A second peer, standing in for another browser. */
function remotePeer(peer: number): { doc: LoroDoc; type: (text: string) => Uint8Array } {
    const doc = new LoroDoc();
    doc.setPeerId(peer);
    return {
        doc,
        type(text: string) {
            const before = doc.oplogVersion();
            doc.getText("body").insert(doc.getText("body").length, text);
            doc.commit();
            return doc.export({ mode: "update", from: before });
        }
    };
}

describe("reference counting", () => {
    it("shares one document and one subscription between two holders", () => {
        const first = store.open(containerId);
        const second = store.open(containerId);

        expect(transport.subscribes(containerId)).toHaveLength(1);
        expect(second.handle.doc).toBe(first.handle.doc);
        expect(store.openCount).toBe(1);
    });

    it("stays subscribed while one holder remains, and unsubscribes when the last one goes", () => {
        const first = store.open(containerId);
        const second = store.open(containerId);
        transport.acknowledge(containerId);

        first.release();
        expect(transport.sent.filter((message) => message.type === "unsubscribe")).toHaveLength(0);
        expect(store.openCount).toBe(1);

        second.release();
        // Held for a moment first — see below — and then really closed.
        vi.advanceTimersByTime(6_000);
        expect(transport.sent.filter((message) => message.type === "unsubscribe")).toHaveLength(1);
        expect(store.openCount).toBe(0);
    });

    it("ignores a second release from the same lease", () => {
        const first = store.open(containerId);
        const second = store.open(containerId);
        transport.acknowledge(containerId);

        first.release();
        first.release();
        vi.advanceTimersByTime(6_000);
        expect(store.openCount).toBe(1);

        second.release();
        vi.advanceTimersByTime(6_000);
        expect(store.openCount).toBe(0);
    });

    /**
     * **A view being rebuilt is not a document being closed** (ADR 0084).
     *
     * Splitting a pane, dragging a tab to another column and opening the assistant beside a document
     * all tear the view down and put an identical one up in the same breath. Releasing the document
     * there threw the `LoroDoc` away and asked the server for a snapshot of what this tab already
     * had — and took the undo history with it, since a Loro `UndoManager` belongs to the document.
     */
    it("hands the same document back to a view that comes straight back for it", () => {
        const lease = store.open(containerId);
        transport.acknowledge(containerId);
        const doc = lease.handle.doc;
        lease.release();

        const again = store.open(containerId);
        expect(again.handle.doc).toBe(doc);
        // And nothing was asked of the server: the subscription never lapsed.
        expect(transport.subscribes(containerId)).toHaveLength(1);
        expect(transport.sent.filter((message) => message.type === "unsubscribe")).toHaveLength(0);
        again.release();
    });

    it("re-opens a container as a fresh document once the hold has passed", () => {
        const lease = store.open(containerId);
        transport.acknowledge(containerId);
        const doc = lease.handle.doc;
        lease.release();
        vi.advanceTimersByTime(6_000);

        const again = store.open(containerId);
        expect(again.handle.doc).not.toBe(doc);
        expect(transport.subscribes(containerId)).toHaveLength(2);
        // Forgotten means forgotten: nothing to resume from, so no version vector is offered.
        expect(transport.subscribes(containerId)[1]).not.toHaveProperty("version");
        again.release();
    });
});

describe("local updates", () => {
    it("coalesces a burst of keystrokes into one frame", async () => {
        const lease = store.open(containerId);
        transport.acknowledge(containerId);
        await lease.handle.ready;

        const text = lease.handle.doc.getText("body");
        for (const character of "hello") {
            text.insert(text.length, character);
            lease.handle.doc.commit();
        }
        expect(transport.updates()).toHaveLength(0);

        await vi.advanceTimersByTimeAsync(20);
        expect(transport.updates()).toHaveLength(1);

        const receiver = new LoroDoc();
        receiver.import(transport.updates()[0]!.payload);
        expect(receiver.getText("body").toString()).toBe("hello");
    });

    it("does not delay a frame past the ceiling while typing continues", async () => {
        const lease = store.open(containerId);
        transport.acknowledge(containerId);

        const text = lease.handle.doc.getText("body");
        for (let index = 0; index < 20; index += 1) {
            text.insert(text.length, "x");
            lease.handle.doc.commit();
            // Faster than the debounce, so every keystroke pushes it out again.
            await vi.advanceTimersByTimeAsync(4);
        }
        expect(transport.updates().length).toBeGreaterThan(0);
    });

    it("sends nothing while the socket is down, and reconciles on reconnect instead", async () => {
        const lease = store.open(containerId);
        transport.acknowledge(containerId);

        transport.state.value = "reconnecting";
        const text = lease.handle.doc.getText("body");
        text.insert(0, "offline");
        lease.handle.doc.commit();
        await vi.advanceTimersByTimeAsync(100);
        expect(transport.updates()).toHaveLength(0);

        transport.state.value = "open";
        transport.acknowledge(containerId);
        const receiver = new LoroDoc();
        receiver.import(transport.updates()[0]!.payload);
        expect(receiver.getText("body").toString()).toBe("offline");
    });

    it("flushes what is pending when the last holder releases", async () => {
        const lease = store.open(containerId);
        transport.acknowledge(containerId);

        lease.handle.doc.getText("body").insert(0, "unsaved");
        lease.handle.doc.commit();
        lease.release();

        expect(transport.updates()).toHaveLength(1);
        const receiver = new LoroDoc();
        receiver.import(transport.updates()[0]!.payload);
        expect(receiver.getText("body").toString()).toBe("unsaved");
    });
});

describe("remote updates", () => {
    it("applies them, notifies listeners and never sends them back", async () => {
        const lease = store.open(containerId);
        transport.acknowledge(containerId);
        const seen = vi.fn();
        lease.handle.onRemoteUpdate(seen);

        const peer = remotePeer(7);
        transport.deliverBinary(
            { channel: "sync", type: "update", containerId, kind: "content", origin: "another-tab" },
            peer.type("from elsewhere")
        );

        expect(lease.handle.doc.getText("body").toString()).toBe("from elsewhere");
        expect(seen).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(100);
        expect(transport.updates()).toHaveLength(0);
    });

    it("ignores a frame the server stamped with our own client id", () => {
        const lease = store.open(containerId);
        transport.acknowledge(containerId);

        const peer = remotePeer(8);
        transport.deliverBinary(
            { channel: "sync", type: "update", containerId, kind: "content", origin: transport.clientId },
            peer.type("our own echo")
        );
        expect(lease.handle.doc.getText("body").toString()).toBe("");
    });

    it("does not resend remote ops alongside a later local edit", async () => {
        const lease = store.open(containerId);
        transport.acknowledge(containerId);

        const peer = remotePeer(9);
        transport.deliverBinary(
            { channel: "sync", type: "update", containerId, kind: "content", origin: "another-tab" },
            peer.type("theirs ")
        );

        lease.handle.doc.getText("body").insert(lease.handle.doc.getText("body").length, "mine");
        lease.handle.doc.commit();
        await vi.advanceTimersByTimeAsync(20);

        expect(transport.updates()).toHaveLength(1);
        // Importable only by a peer that already has the remote half — which is exactly the claim:
        // the frame carries our ops and nothing else.
        const receiver = new LoroDoc();
        receiver.import(peer.doc.export({ mode: "snapshot" }));
        receiver.import(transport.updates()[0]!.payload);
        expect(receiver.getText("body").toString()).toBe("theirs mine");
    });

    it("routes a frame to the document it names and no other", () => {
        const first = store.open(containerId);
        const second = store.open(otherId);
        transport.acknowledge(containerId);
        transport.acknowledge(otherId);

        transport.deliverBinary(
            { channel: "sync", type: "update", containerId: otherId, kind: "content", origin: "another-tab" },
            remotePeer(10).type("only here")
        );
        expect(first.handle.doc.getText("body").toString()).toBe("");
        expect(second.handle.doc.getText("body").toString()).toBe("only here");
    });
});

/**
 * **Whose write is arriving** — the one thing this store says about an update beyond its bytes.
 *
 * An editor may let a person take back an edit the assistant wrote into a document they have open
 * (ADR 0084), and the provenance cannot come from the CRDT: Loro raises an imported change with an
 * empty origin and no argument to `import` would fill one in. So it comes from the frame, and this is
 * where the two meet. The assertions are what an editor sees *while the change is landing*, because
 * that is the only moment the answer exists.
 */
describe("who wrote an arriving update", () => {
    /** A peer of its own each time: the same ops from the same peer twice are an import of nothing. */
    let peers = 20;

    function applyingAs(origin: string): (string | undefined)[] {
        const lease = store.open(containerId);
        transport.acknowledge(containerId);
        const seen: (string | undefined)[] = [];
        lease.handle.doc.subscribe(() => seen.push(incomingWrite()));

        const peer = remotePeer((peers += 1));
        transport.deliverBinary(
            { channel: "sync", type: "update", containerId, kind: "content", origin },
            peer.type(`a sentence from ${peers}`)
        );
        return seen;
    }

    it("says so while the assistant's own write lands", () => {
        expect(applyingAs(serverWriteOrigin("note-1", "me"))).toEqual(["assistant"]);
        // And not a moment longer: nothing after the import may read it as provenance.
        expect(incomingWrite()).toBeUndefined();
    });

    it("says nothing about somebody else's assistant", () => {
        // A document two people share. Their assistant's edit is their work, and Ctrl-Z here must not
        // reach it — the same rule that keeps it off a colleague's typing.
        expect(applyingAs(serverWriteOrigin("note-1", "somebody-else"))).toEqual([undefined]);
    });

    it("says nothing about the server's other writes, or another tab's", () => {
        // A mail mirror filling a message, a wiki sync, a projection: the server, but nobody's undo.
        expect(applyingAs(serverWriteOrigin("note-1"))).toEqual([undefined]);
        expect(applyingAs("another-tab")).toEqual([undefined]);
    });
});

describe("presence", () => {
    it("adds and removes peers, and never lists this tab", () => {
        const lease = store.open(containerId);
        transport.acknowledge(containerId);

        transport.deliver({
            channel: "presence",
            type: "state",
            containerId,
            clientId: "them",
            userId: otherId,
            displayName: "Someone",
            state: { anchor: 3 }
        });
        transport.deliver({
            channel: "presence",
            type: "state",
            containerId,
            clientId: transport.clientId,
            userId: otherId,
            displayName: "Us",
            state: { anchor: 9 }
        });

        expect(lease.handle.presence.peers.value.map((peer) => peer.clientId)).toEqual(["them"]);
        expect(lease.handle.presence.peers.value[0]!.state).toEqual({ anchor: 3 });

        // A second state from the same peer replaces rather than duplicates.
        transport.deliver({
            channel: "presence",
            type: "state",
            containerId,
            clientId: "them",
            userId: otherId,
            displayName: "Someone",
            state: { anchor: 5 }
        });
        expect(lease.handle.presence.peers.value).toHaveLength(1);
        expect(lease.handle.presence.peers.value[0]!.state).toEqual({ anchor: 5 });

        transport.deliver({ channel: "presence", type: "left", containerId, clientId: "them" });
        expect(lease.handle.presence.peers.value).toEqual([]);
    });

    it("throttles publishes and keeps only the newest state", async () => {
        const lease = store.open(containerId);
        transport.acknowledge(containerId);

        lease.handle.presence.publish({ anchor: 1 });
        lease.handle.presence.publish({ anchor: 2 });
        lease.handle.presence.publish({ anchor: 3 });

        const awareness = () => transport.sent.filter((message) => message.type === "awareness");
        expect(awareness()).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(60);
        expect(awareness()).toHaveLength(2);
        expect(awareness()[1]).toMatchObject({ state: { anchor: 3 } });
    });

    it("drops every peer when the socket goes away", () => {
        const lease = store.open(containerId);
        transport.acknowledge(containerId);
        transport.deliver({
            channel: "presence",
            type: "state",
            containerId,
            clientId: "them",
            userId: otherId,
            displayName: "Someone",
            state: {}
        });

        transport.state.value = "reconnecting";
        expect(lease.handle.presence.peers.value).toEqual([]);
    });
});

describe("reconnect", () => {
    it("re-subscribes every open document with its current version vector", () => {
        const first = store.open(containerId);
        const second = store.open(otherId);
        transport.acknowledge(containerId);
        transport.acknowledge(otherId);

        transport.deliverBinary(
            { channel: "sync", type: "update", containerId, kind: "content", origin: "another-tab" },
            remotePeer(11).type("content")
        );

        transport.state.value = "reconnecting";
        transport.state.value = "open";

        expect(transport.subscribes(containerId)).toHaveLength(2);
        expect(transport.subscribes(otherId)).toHaveLength(2);
        // Both were synced once, so both resume rather than ask for a fresh snapshot.
        expect(transport.subscribes(containerId)[1]).toHaveProperty("version");
        expect(transport.subscribes(otherId)[1]).toHaveProperty("version");

        first.release();
        second.release();
    });

    it("subscribes a document opened while the socket was down, once it comes back", () => {
        transport.state.value = "reconnecting";
        store.open(containerId);
        expect(transport.subscribes(containerId)).toHaveLength(0);

        transport.state.value = "open";
        expect(transport.subscribes(containerId)).toHaveLength(1);
    });
});

describe("access", () => {
    it("rejects ready and marks the handle dead when the server refuses", async () => {
        const lease = store.open(containerId);
        transport.deliver({
            channel: "sync",
            type: "syncError",
            containerId,
            kind: "content",
            code: "forbidden",
            message: "No access to this container"
        });

        await expect(lease.handle.ready).rejects.toThrow(/no access/i);
        expect(lease.status.value).toBe("forbidden");
    });

    it("marks a handle dead when the subscription is withdrawn mid-session", async () => {
        const lease = store.open(containerId);
        transport.acknowledge(containerId);
        await lease.handle.ready;
        expect(lease.status.value).toBe("open");

        transport.deliver({ channel: "sync", type: "unsubscribed", containerId, kind: "content", reason: "deleted" });
        expect(lease.status.value).toBe("deleted");
    });

    it("keeps a transient error to the log", async () => {
        const lease = store.open(containerId);
        transport.acknowledge(containerId);
        transport.deliver({
            channel: "sync",
            type: "syncError",
            containerId,
            kind: "content",
            code: "internal",
            message: "Could not load this container"
        });

        await expect(lease.handle.ready).resolves.toBeUndefined();
        expect(lease.status.value).toBe("open");
    });

    /**
     * A rejected update is not re-sent by the next flush — `sent` moved past it when it went out — so
     * the store asks again, and the reconcile on the answer re-sends what the server lacks. Without
     * it, the edits a tab made while the server could not write reached nobody until a reload
     * (chaos harness, `db-down`).
     */
    it("re-subscribes after a rejected update and re-sends what the server lacks", async () => {
        const lease = store.open(containerId);
        transport.acknowledge(containerId);
        await lease.handle.ready;

        lease.handle.doc.getText("body").insert(0, "refused");
        lease.handle.doc.commit();
        await vi.advanceTimersByTimeAsync(20);
        expect(transport.updates()).toHaveLength(1);
        transport.deliver({
            channel: "sync",
            type: "syncError",
            containerId,
            kind: "content",
            code: "rejected",
            message: "This update could not be applied"
        });
        expect(transport.subscribes(containerId)).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(1_000);
        expect(transport.subscribes(containerId)).toHaveLength(2);
        // The server never took it, so its version vector is still empty.
        transport.acknowledge(containerId);
        expect(transport.updates()).toHaveLength(2);
        const receiver = new LoroDoc();
        receiver.import(transport.updates()[1]!.payload);
        expect(receiver.getText("body").toString()).toBe("refused");
    });
});
