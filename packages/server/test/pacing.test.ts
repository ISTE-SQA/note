import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "../src/logger.js";
import type { Connection } from "../src/ws/gateway.js";
import { acknowledged, maxBufferedBytes, pingsOf } from "../src/ws/pacing.js";

/**
 * What a push accepts as "the peer has read this" (security review 2026-09-17, M4).
 *
 * A fake socket, because the peer under test is a hostile one: it writes pongs nobody asked for and
 * reads nothing, which no real client library can be made to do.
 */
const log = { warn: () => {}, info: () => {}, debug: () => {}, error: () => {} } as unknown as Logger;

class FakeSocket extends EventEmitter {
    readonly OPEN = 1;
    readyState = 1;
    bufferedAmount = 0;
    readonly pinged: Buffer[] = [];
    terminated = false;
    ping(data?: Buffer): void {
        this.pinged.push(data ?? Buffer.alloc(0));
    }
    terminate(): void {
        this.terminated = true;
        this.readyState = 3;
        this.emit("close");
    }
}

function connectionOver(socket: FakeSocket): Connection {
    return { socket, principal: { userId: "019f0000-0000-7000-8000-0000000000ff" } } as unknown as Connection;
}

describe("a push waits for its own pong", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it("is not acknowledged by a pong that does not carry the ping's payload", async () => {
        const socket = new FakeSocket();
        let settled: boolean | undefined;
        void acknowledged(connectionOver(socket), { since: 0 }, log, "test").then((value) => (settled = value));
        await vi.advanceTimersByTimeAsync(0);

        // Unsolicited, empty, and a guess: none of them is proof the peer read up to the ping.
        socket.emit("pong", Buffer.alloc(0));
        socket.emit("pong", Buffer.from("0000000000000000"));
        socket.emit("pong", Buffer.alloc(16));
        await vi.advanceTimersByTimeAsync(1000);
        expect(settled).toBeUndefined();

        // The nonce itself is random bytes, not something a peer could predict without reading.
        expect(socket.pinged).toHaveLength(1);
        expect(socket.pinged[0]!.byteLength).toBe(16);

        socket.emit("pong", socket.pinged[0]);
        await vi.advanceTimersByTimeAsync(0);
        expect(settled).toBe(true);
    });

    it("is acknowledged by an answer to a later ping, which the RFC lets a peer send instead", async () => {
        const socket = new FakeSocket();
        let settled: boolean | undefined;
        void acknowledged(connectionOver(socket), { since: 0 }, log, "test").then((value) => (settled = value));
        await vi.advanceTimersByTimeAsync(0);
        // The heartbeat pings the same socket after it.
        expect(pingsOf(socket as never).beat()).toBe(true);
        expect(socket.pinged).toHaveLength(2);

        socket.emit("pong", socket.pinged[1]);
        await vi.advanceTimersByTimeAsync(0);
        expect(settled).toBe(true);
    });

    it("gives up on a socket that has stopped reading however many pongs it writes", async () => {
        const socket = new FakeSocket();
        const quiet = { since: 0 };
        for (let round = 0; round < 10; round++) {
            const waiting = acknowledged(connectionOver(socket), quiet, log, "test");
            // A pong every few milliseconds, none of them an answer.
            for (let tick = 0; tick < 50; tick++) {
                socket.emit("pong", Buffer.alloc(16));
                await vi.advanceTimersByTimeAsync(200);
            }
            if (!(await waiting)) {
                expect(round).toBeGreaterThanOrEqual(5);
                return;
            }
        }
        throw new Error("the push never gave up");
    });

    it("terminates a socket holding more than the ceiling, rather than queueing behind it", async () => {
        const socket = new FakeSocket();
        socket.bufferedAmount = maxBufferedBytes + 1;
        expect(await acknowledged(connectionOver(socket), { since: 0 }, log, "test")).toBe(false);
        expect(socket.terminated).toBe(true);
        expect(socket.pinged).toHaveLength(0);
    });
});

describe("the heartbeat", () => {
    it("counts only an answer to a ping this server sent", () => {
        const socket = new FakeSocket();
        const pings = pingsOf(socket as never);
        expect(pings.beat()).toBe(true);

        socket.emit("pong", Buffer.alloc(0));
        socket.emit("pong", Buffer.alloc(16));
        expect(pings.beat(), "unsolicited pongs do not keep a socket alive").toBe(false);
    });

    it("keeps a socket that answers alive", () => {
        const socket = new FakeSocket();
        const pings = pingsOf(socket as never);
        expect(pings.beat()).toBe(true);
        socket.emit("pong", socket.pinged.at(-1));
        expect(pings.beat()).toBe(true);
        socket.emit("pong", socket.pinged.at(-1));
        expect(pings.beat()).toBe(true);
    });
});
