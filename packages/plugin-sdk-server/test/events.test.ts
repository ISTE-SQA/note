import { wsCloseCodes } from "@note/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PluginEventStream, definePluginService, toWebSocketUrl, type WebSocketLike } from "../src/index.js";

/**
 * The stream is driven entirely through the injected socket factory, so these tests never open a
 * real connection: `FakeSocket` *is* the platform for the duration of a test. Reconnect delays run
 * on fake timers.
 */

class FakeSocket implements WebSocketLike {
    readyState = 0;
    readonly sent: unknown[] = [];
    closedWith: number | undefined;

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
        this.closedWith = code;
        this.readyState = 3;
        this.emit("close", { code: code ?? 1000 });
    }

    // --- test-side drivers ------------------------------------------------------------------------

    accept(): void {
        this.readyState = 1;
        this.emit("open", {});
    }

    deliver(message: unknown): void {
        this.emit("message", { data: JSON.stringify(message) });
    }

    /** A close initiated by the platform (or the network), which the stream did not ask for. */
    drop(code: number): void {
        this.readyState = 3;
        this.emit("close", { code });
    }

    private emit(type: string, event: unknown): void {
        for (const listener of this.listeners.get(type) ?? []) {
            listener(event);
        }
    }
}

/** Ids on the wire are UUIDv7 (`idSchema`); a frame with anything else is dropped as unparseable. */
const containerId = "018f0c6e-0000-7000-8000-000000000001";
const otherContainerId = "018f0c6e-0000-7000-8000-000000000009";

const welcome = {
    channel: "system",
    type: "serviceWelcome",
    pluginId: "dev.note.document",
    containerTypes: ["document"],
    serverTime: "2026-01-01T00:00:00.000Z"
};

function makeStream(): { stream: PluginEventStream; sockets: FakeSocket[]; urls: string[] } {
    const sockets: FakeSocket[] = [];
    const urls: string[] = [];
    const stream = new PluginEventStream({
        baseUrl: "https://note.example.com",
        token: "svc_token_value",
        reconnect: { baseDelayMs: 100, maxDelayMs: 1000 },
        createWebSocket: (url) => {
            urls.push(url);
            const socket = new FakeSocket();
            sockets.push(socket);
            return socket;
        }
    });
    return { stream, sockets, urls };
}

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

describe("handshake", () => {
    it("rewrites the platform origin to a websocket url", () => {
        expect(toWebSocketUrl("https://note.example.com")).toBe("wss://note.example.com/api/ws");
        expect(toWebSocketUrl("http://localhost:3000")).toBe("ws://localhost:3000/api/ws");
    });

    it("sends serviceHello and becomes open on serviceWelcome", async () => {
        const { stream, sockets, urls } = makeStream();
        const states: string[] = [];
        stream.onStateChange((state) => states.push(state));

        stream.start();
        expect(urls).toEqual(["wss://note.example.com/api/ws"]);
        expect(stream.state).toBe("connecting");

        sockets[0]!.accept();
        expect(sockets[0]!.sent).toEqual([
            {
                channel: "system",
                type: "serviceHello",
                serviceToken: "svc_token_value",
                clientId: stream.clientId
            }
        ]);

        const ready = stream.ready();
        sockets[0]!.deliver(welcome);

        await expect(ready).resolves.toEqual({ pluginId: "dev.note.document", containerTypes: ["document"] });
        expect(stream.state).toBe("open");
        expect(states).toEqual(["connecting", "open"]);
        // The handshake frame must satisfy the protocol's own bounds.
        expect(stream.clientId.length).toBeGreaterThanOrEqual(8);
    });

    it("dispatches containerChanged and ignores frames it does not understand", async () => {
        const { stream, sockets } = makeStream();
        const seen: string[] = [];
        stream.onContainerChanged((event) => seen.push(`${event.change}:${event.containerId}`));

        stream.start();
        sockets[0]!.accept();
        sockets[0]!.deliver(welcome);
        await vi.advanceTimersByTimeAsync(0);

        sockets[0]!.deliver({
            channel: "system",
            type: "containerChanged",
            containerId,
            parentId: null,
            change: "updated"
        });
        sockets[0]!.deliver({ channel: "system", type: "notAThing" });
        sockets[0]!.deliver({ channel: "system", type: "pong" });

        expect(seen).toEqual([`updated:${containerId}`]);
    });

    it("pings while idle so a proxy does not reap the socket", async () => {
        const { stream, sockets } = makeStream();
        stream.start();
        sockets[0]!.accept();
        sockets[0]!.deliver(welcome);

        await vi.advanceTimersByTimeAsync(31_000);

        expect(sockets[0]!.sent.slice(1)).toEqual([{ channel: "system", type: "ping" }]);
        stream.close();
    });

    it("gives up on a socket that never answers the hello", async () => {
        const { stream, sockets } = makeStream();
        stream.start();
        sockets[0]!.accept();

        await vi.advanceTimersByTimeAsync(11_000);
        expect(sockets[0]!.closedWith).toBe(1000);

        await vi.advanceTimersByTimeAsync(1000);
        expect(sockets).toHaveLength(2);
        stream.close();
    });
});

describe("reconnection", () => {
    it("reconnects after an unexpected close and completes a fresh handshake", async () => {
        const { stream, sockets } = makeStream();
        const states: string[] = [];
        stream.onStateChange((state) => states.push(state));

        stream.start();
        sockets[0]!.accept();
        sockets[0]!.deliver(welcome);
        expect(stream.state).toBe("open");

        sockets[0]!.drop(1006);
        expect(stream.state).toBe("reconnecting");
        expect(sockets).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(1000);
        expect(sockets).toHaveLength(2);

        sockets[1]!.accept();
        sockets[1]!.deliver(welcome);
        expect(stream.state).toBe("open");
        expect(states).toEqual(["connecting", "open", "reconnecting", "open"]);

        stream.close();
        expect(stream.state).toBe("closed");
    });

    it("does not reconnect when the token was rejected", async () => {
        const { stream, sockets } = makeStream();
        const ready = stream.ready().catch((error: unknown) => error);

        stream.start();
        sockets[0]!.accept();
        sockets[0]!.drop(wsCloseCodes.unauthorized);

        await vi.advanceTimersByTimeAsync(60_000);

        expect(sockets).toHaveLength(1);
        expect(stream.state).toBe("closed");
        expect(await ready).toMatchObject({ code: "unauthorized", status: 401 });
    });
});

describe("definePluginService", () => {
    it("starts both halves and hands container events to the plugin", async () => {
        const sockets: FakeSocket[] = [];
        const seen: string[] = [];
        const service = definePluginService({
            baseUrl: "https://note.example.com",
            token: "svc_token_value",
            handleSignals: false,
            fetch: () => Promise.reject(new Error("no HTTP in this test")),
            createWebSocket: () => {
                const socket = new FakeSocket();
                sockets.push(socket);
                return socket;
            },
            onContainerChanged: (event) => {
                seen.push(event.containerId);
            }
        });

        const started = service.start();
        sockets[0]!.accept();
        sockets[0]!.deliver(welcome);

        await expect(started).resolves.toMatchObject({ pluginId: "dev.note.document" });

        sockets[0]!.deliver({
            channel: "system",
            type: "containerChanged",
            containerId: otherContainerId,
            parentId: null,
            change: "created"
        });
        expect(seen).toEqual([otherContainerId]);

        service.stop();
        expect(service.events.state).toBe("closed");
    });
});
