import { Connection } from "@/lib/connection";
import { wsCloseCodes } from "@note/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A socket the server asks to catch up (`wsCloseCodes.resync`, 2026-12-14).
 *
 * The server closes every person's socket after a gap in the bus between its instances, because
 * frames meant for them may have been lost. The window must come back **at once** — not on the
 * backoff's ladder, and not counted as a failure — and resume from a position it held before the gap
 * began: the last one it was told may already count the changes whose frames went nowhere.
 */

vi.mock("@/state/auth", () => ({
    api: {
        validToken: async () => "a-token",
        token: "a-token",
        onTokenChanged: () => () => undefined
    }
}));

class FakeSocket {
    static readonly OPEN = 1;
    static readonly CLOSED = 3;
    readyState = FakeSocket.OPEN;
    binaryType = "";
    readonly sent: string[] = [];
    private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

    addEventListener(type: string, listener: (event: unknown) => void): void {
        const set = this.listeners.get(type) ?? new Set();
        set.add(listener);
        this.listeners.set(type, set);
    }

    send(data: string): void {
        this.sent.push(data);
    }

    close(): void {
        this.readyState = FakeSocket.CLOSED;
    }

    emit(type: string, event: unknown): void {
        for (const listener of this.listeners.get(type) ?? []) {
            listener(event);
        }
    }

    deliver(frame: unknown): void {
        this.emit("message", { data: JSON.stringify(frame) });
    }
}

let sockets: FakeSocket[];

beforeEach(() => {
    vi.useFakeTimers();
    sockets = [];
    vi.stubGlobal(
        "WebSocket",
        Object.assign(
            function () {
                const socket = new FakeSocket();
                sockets.push(socket);
                return socket;
            } as never,
            { OPEN: FakeSocket.OPEN, CLOSED: FakeSocket.CLOSED }
        )
    );
    vi.stubGlobal("window", { location: { href: "https://note.test/" } });
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

function welcome(socket: FakeSocket, position: number): void {
    socket.emit("open", {});
    socket.deliver({
        channel: "system",
        type: "welcome",
        userId: "01a00000-0000-7000-8000-000000000000",
        serverTime: new Date().toISOString(),
        pluginRegistryVersion: 1,
        position
    });
}

/** Welcomed at 100, then told 150 ten seconds later and 200 ten seconds after that. */
async function toldThreePositions(): Promise<Connection> {
    const connection = new Connection();
    await connection.connect();
    welcome(sockets[0]!, 100);
    await vi.advanceTimersByTimeAsync(10_000);
    sockets[0]!.deliver({ channel: "system", type: "pong", position: 150 });
    await vi.advanceTimersByTimeAsync(10_000);
    sockets[0]!.deliver({ channel: "system", type: "pong", position: 200 });
    return connection;
}

describe("a socket the server asks to catch up", () => {
    it("reconnects at once, without counting a failure", async () => {
        const connection = await toldThreePositions();

        sockets[0]!.emit("close", { code: wsCloseCodes.resync, reason: "" });
        await vi.advanceTimersByTimeAsync(260);

        expect(sockets).toHaveLength(2);
        expect(connection.failures.value).toBe(0);
        expect(connection.looksOffline.value).toBe(false);
        connection.close();
    });

    it("resumes from a position it was told before the gap began", async () => {
        const connection = await toldThreePositions();

        // Frames may have been lost from fifteen seconds ago: 200 and 150 were told since, 100 before.
        sockets[0]!.emit("close", { code: wsCloseCodes.resync, reason: "15000" });
        await vi.advanceTimersByTimeAsync(260);
        welcome(sockets[1]!, 210);

        expect(connection.resumeFrom).toBe(100);
        connection.close();
    });

    it("resumes from the oldest it remembers when the gap reaches back further than that", async () => {
        const connection = await toldThreePositions();

        sockets[0]!.emit("close", { code: wsCloseCodes.resync, reason: "3600000" });
        await vi.advanceTimersByTimeAsync(260);
        welcome(sockets[1]!, 210);

        expect(connection.resumeFrom).toBe(100);
        connection.close();
    });

    it("resumes from the last position when the server cannot say when the gap began", async () => {
        const connection = await toldThreePositions();

        sockets[0]!.emit("close", { code: wsCloseCodes.resync, reason: "" });
        await vi.advanceTimersByTimeAsync(260);
        welcome(sockets[1]!, 210);

        expect(connection.resumeFrom).toBe(200);
        connection.close();
    });

    it("still backs off for any other close, as before", async () => {
        const connection = await toldThreePositions();

        sockets[0]!.emit("close", { code: wsCloseCodes.goingAway, reason: "" });
        await vi.advanceTimersByTimeAsync(10);

        expect(connection.failures.value).toBe(1);
        connection.close();
    });
});
