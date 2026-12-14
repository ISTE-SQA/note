import { wsCloseCodes, type ContainerChanged } from "@note/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FeedPositions } from "../src/catch-up.js";
import { PluginEventStream, definePluginService, type WebSocketLike } from "../src/index.js";

/**
 * A service's socket resumes where the last one stopped (2026-12-14): the platform's position from
 * `serviceWelcome`/`pong`, asked for again as `serviceCatchUp` on the next socket, and the answer
 * replayed to the plugin's handlers. The fake socket is the platform.
 */

class FakeSocket implements WebSocketLike {
    readyState = 0;
    readonly sent: { type?: string; [key: string]: unknown }[] = [];
    private readonly listeners = new Map<string, Set<(event: any) => void>>();

    addEventListener(type: string, listener: (event: any) => void): void {
        const set = this.listeners.get(type) ?? new Set();
        set.add(listener);
        this.listeners.set(type, set);
    }

    send(data: string): void {
        this.sent.push(JSON.parse(data));
    }

    close(code?: number): void {
        this.readyState = 3;
        this.emit("close", { code: code ?? 1000 });
    }

    open(position?: number): void {
        this.readyState = 1;
        this.emit("open", {});
        this.deliver({ ...welcome, ...(position !== undefined && { position }) });
    }

    deliver(message: unknown): void {
        this.emit("message", { data: JSON.stringify(message) });
    }

    drop(code: number, reason = ""): void {
        this.readyState = 3;
        this.emit("close", { code, reason });
    }

    private emit(type: string, event: unknown): void {
        for (const listener of this.listeners.get(type) ?? []) {
            listener(event);
        }
    }
}

const welcome = {
    channel: "system",
    type: "serviceWelcome",
    pluginId: "dev.note.mail",
    containerTypes: ["mail-draft"],
    serverTime: "2026-01-01T00:00:00.000Z"
};

const missed = "018f0c6e-0000-7000-8000-000000000001";
const later = "018f0c6e-0000-7000-8000-000000000002";

function catchUpsOf(socket: FakeSocket): unknown[] {
    return socket.sent.filter((frame) => frame.type === "serviceCatchUp");
}

function harness(): { stream: PluginEventStream; sockets: FakeSocket[] } {
    const sockets: FakeSocket[] = [];
    const stream = new PluginEventStream({
        baseUrl: "https://note.example.com",
        token: "svc_token_value",
        reconnect: { baseDelayMs: 100, maxDelayMs: 1000 },
        heartbeatMs: 0,
        createWebSocket: () => {
            const socket = new FakeSocket();
            sockets.push(socket);
            return socket;
        }
    });
    return { stream, sockets };
}

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

describe("FeedPositions", () => {
    it("owes nothing until a socket has heard a position and closed", () => {
        const positions = new FeedPositions();
        expect(positions.request()).toBeUndefined();
        positions.heard(10, 1_000);
        expect(positions.request()).toBeUndefined();
        positions.closed(undefined, 2_000);
        expect(positions.request(5_000)).toEqual({ since: 10, ageMs: 4_000 });
    });

    it("rewinds a resync to the newest position heard before frames were lost", () => {
        const positions = new FeedPositions();
        positions.heard(10, 1_000);
        positions.heard(20, 31_000);
        positions.heard(30, 61_000);
        // Lost since 40 s ago, at 70 s: from 30 s on. 20 was heard at 31 s, after; 10 at 1 s.
        positions.closed("40000", 70_000);
        expect(positions.request(70_000)).toEqual({ since: 10, ageMs: 69_000 });
    });

    it("keeps owing the earliest position until an answer arrives", () => {
        const positions = new FeedPositions();
        positions.heard(10, 0);
        positions.closed(undefined, 1);
        positions.heard(50, 2);
        positions.closed(undefined, 3);
        expect(positions.request(3)?.since).toBe(10);
        positions.answered();
        expect(positions.request(3)).toBeUndefined();
    });
});

describe("a reconnect catches up", () => {
    it("asks from the last position and replays the answer to the handlers", async () => {
        const { stream, sockets } = harness();
        const seen: [string, string, boolean][] = [];
        stream.onContainerChanged((event, meta) => seen.push([event.containerId, event.change, meta.replayed]));

        stream.start();
        sockets[0]!.open(100);
        sockets[0]!.deliver({ channel: "system", type: "pong", position: 140 });
        expect(catchUpsOf(sockets[0]!)).toEqual([]);

        await vi.advanceTimersByTimeAsync(5_000);
        sockets[0]!.drop(1006);
        await vi.advanceTimersByTimeAsync(1_000);
        sockets[1]!.open(180);

        expect(catchUpsOf(sockets[1]!)).toEqual([
            { channel: "system", type: "serviceCatchUp", since: 140, ageMs: 6_000 }
        ]);
        sockets[1]!.deliver({
            channel: "system",
            type: "serviceChanges",
            changes: [{ containerId: missed, parentId: null, change: "created" }],
            truncated: false
        });
        sockets[1]!.deliver({
            channel: "system",
            type: "containerChanged",
            containerId: later,
            parentId: null,
            change: "updated"
        });
        expect(seen).toEqual([
            [missed, "created", true],
            [later, "updated", false]
        ]);
        stream.close();
    });

    it("reconnects at once on resync and resumes from before the gap", async () => {
        const { stream, sockets } = harness();
        stream.start();
        sockets[0]!.open(100);
        await vi.advanceTimersByTimeAsync(30_000);
        sockets[0]!.deliver({ channel: "system", type: "pong", position: 200 });
        await vi.advanceTimersByTimeAsync(10_000);

        // Frames lost since 20 s ago: position 200 (heard 10 s ago) may already count them.
        sockets[0]!.drop(wsCloseCodes.resync, "20000");
        await vi.advanceTimersByTimeAsync(250);
        expect(sockets).toHaveLength(2);
        sockets[1]!.open(300);
        expect(catchUpsOf(sockets[1]!)).toEqual([
            { channel: "system", type: "serviceCatchUp", since: 100, ageMs: 40_250 }
        ]);
        stream.close();
    });

    it("does not ask a platform that names no position", async () => {
        const { stream, sockets } = harness();
        stream.start();
        sockets[0]!.open(100);
        sockets[0]!.drop(1006);
        await vi.advanceTimersByTimeAsync(1_000);
        sockets[1]!.open();
        expect(catchUpsOf(sockets[1]!)).toEqual([]);
        stream.close();
    });
});

describe("definePluginService", () => {
    it("runs replayed changes one at a time", async () => {
        const sockets: FakeSocket[] = [];
        const running: string[] = [];
        const order: string[] = [];
        let release: () => void = () => {};
        const service = definePluginService({
            baseUrl: "https://note.example.com",
            token: "svc_token_value",
            handleSignals: false,
            heartbeatMs: 0,
            reconnect: { baseDelayMs: 100, maxDelayMs: 1000 },
            fetch: () => Promise.reject(new Error("no HTTP in this test")),
            createWebSocket: () => {
                const socket = new FakeSocket();
                sockets.push(socket);
                return socket;
            },
            onContainerChanged: async (event: ContainerChanged) => {
                running.push(event.containerId);
                if (event.containerId === missed) {
                    await new Promise<void>((resolve) => (release = resolve));
                }
                order.push(event.containerId);
            }
        });
        const started = service.start();
        sockets[0]!.open(100);
        await started;
        sockets[0]!.drop(1006);
        await vi.advanceTimersByTimeAsync(1_000);
        sockets[1]!.open(120);
        sockets[1]!.deliver({
            channel: "system",
            type: "serviceChanges",
            changes: [
                { containerId: missed, parentId: null, change: "created" },
                { containerId: later, parentId: null, change: "deleted" }
            ],
            truncated: false
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(running).toEqual([missed]);
        release();
        await vi.advanceTimersByTimeAsync(0);
        expect(order).toEqual([missed, later]);
        service.stop();
    });
});
