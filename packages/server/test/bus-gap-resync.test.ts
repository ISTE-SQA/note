import { EventEmitter } from "node:events";
import { wsCloseCodes } from "@note/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AclService } from "../src/containers/acl.js";
import type { ContainerTypeRegistry } from "../src/containers/registry.js";
import type { CrdtService } from "../src/crdt/service.js";
import type { Logger } from "../src/logger.js";
import { RedisBus, type Bus, type BusGap, type GapListener } from "../src/ws/bus.js";
import { ConnectionRegistry, type Connection, type ServiceConnection } from "../src/ws/gateway.js";
import { SyncHub } from "../src/ws/sync.js";

/**
 * A gap in the bus between instances resyncs **sockets**, not only documents (2026-12-14).
 *
 * Redis pub/sub delivers at most once. While the link was down, a row, a nudge, a notification or an
 * agent frame another instance published went nowhere, and a socket that stayed connected never heard
 * of it — only the CRDT documents were re-read. Every client now catches up after a reconnect, so the
 * gap asks each person's socket to reconnect, and says how long ago frames may first have been lost
 * so the client resumes from a position it held before then.
 */

const log = { warn: () => {}, error: () => {}, info: () => {}, debug: () => {} } as unknown as Logger;

/** A bus whose gap is fired by hand. */
class GappyBus implements Bus {
    readonly instanceId = "instance-under-test";
    private readonly gapListeners = new Set<GapListener>();

    publish(): void {}

    subscribe(): () => void {
        return () => undefined;
    }

    onGap(listener: GapListener): () => void {
        this.gapListeners.add(listener);
        return () => this.gapListeners.delete(listener);
    }

    gap(gap: BusGap): void {
        for (const listener of this.gapListeners) {
            listener(gap);
        }
    }

    async close(): Promise<void> {}
}

interface Closed {
    code: number;
    reason: string;
}

function userSocket(userId: string, closed: Closed[], scope?: string): Connection {
    const socket = { readyState: 1, OPEN: 1 };
    return {
        socket,
        clientId: `${userId}-tab`,
        principal: { userId, ...(scope && { scope }) },
        subscriptions: new Set(),
        close: (code: number, reason: string) => {
            socket.readyState = 3;
            closed.push({ code, reason });
        }
    } as unknown as Connection;
}

function hub(registry: ConnectionRegistry, bus: Bus): SyncHub {
    return new SyncHub(
        registry,
        { onRepaired: () => () => undefined, resident: () => [] } as unknown as CrdtService,
        {} as unknown as AclService,
        {} as unknown as ContainerTypeRegistry,
        bus,
        log
    );
}

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

describe("a gap in the bus", () => {
    it("asks every person's socket to reconnect at once, saying how long ago frames may have been lost", async () => {
        const registry = new ConnectionRegistry();
        const closed: Closed[] = [];
        registry.add(userSocket("019f0000-0000-7000-8000-0000000000a1", closed));
        registry.add(userSocket("019f0000-0000-7000-8000-0000000000a2", closed));
        const bus = new GappyBus();
        const sync = hub(registry, bus);
        sync.start();

        bus.gap({ since: Date.now() - 90_000 });
        // Spread, so not in the same tick; all of them within the spread.
        expect(closed).toEqual([]);
        await vi.advanceTimersByTimeAsync(5_000);

        expect(closed.map((entry) => entry.code)).toEqual([wsCloseCodes.resync, wsCloseCodes.resync]);
        for (const entry of closed) {
            // Counted at the moment of closing, so it covers the wait as well as the outage.
            expect(Number(entry.reason)).toBeGreaterThanOrEqual(90_000);
            expect(Number(entry.reason)).toBeLessThanOrEqual(95_000);
        }
        sync.stop();
    });

    it("leaves the reason empty when nobody can say when the gap began", async () => {
        const registry = new ConnectionRegistry();
        const closed: Closed[] = [];
        registry.add(userSocket("019f0000-0000-7000-8000-0000000000a1", closed));
        const bus = new GappyBus();
        const sync = hub(registry, bus);
        sync.start();

        bus.gap({ since: undefined });
        await vi.advanceTimersByTimeAsync(5_000);

        expect(closed).toEqual([{ code: wsCloseCodes.resync, reason: "" }]);
        sync.stop();
    });

    it("leaves a render token's socket alone: it may not ask for a catch-up", async () => {
        const registry = new ConnectionRegistry();
        const closed: Closed[] = [];
        registry.add(
            userSocket("019f0000-0000-7000-8000-0000000000a1", closed, "019f0000-0000-7000-8000-0000000000c1")
        );
        const bus = new GappyBus();
        const sync = hub(registry, bus);
        sync.start();

        bus.gap({ since: Date.now() });
        await vi.advanceTimersByTimeAsync(5_000);

        expect(closed).toEqual([]);
        sync.stop();
    });

    it("asks a plugin service's socket too: its SDK catches up with serviceCatchUp", async () => {
        const registry = new ConnectionRegistry();
        const closed: Closed[] = [];
        const socket = { readyState: 1, OPEN: 1 };
        registry.addService({
            socket,
            close: (code: number, reason: string) => closed.push({ code, reason })
        } as unknown as ServiceConnection);
        const bus = new GappyBus();
        const sync = hub(registry, bus);
        sync.start();

        bus.gap({ since: Date.now() - 2_000 });
        await vi.advanceTimersByTimeAsync(5_000);

        expect(closed).toHaveLength(1);
        expect(closed[0]!.code).toBe(wsCloseCodes.resync);
        expect(Number(closed[0]!.reason)).toBeGreaterThanOrEqual(2_000);
        sync.stop();
    });

    it("skips a socket that has gone by its turn", async () => {
        const registry = new ConnectionRegistry();
        const closed: Closed[] = [];
        const tab = userSocket("019f0000-0000-7000-8000-0000000000a1", closed);
        registry.add(tab);

        registry.resyncAll(Date.now());
        (tab.socket as unknown as { readyState: number }).readyState = 3;
        await vi.advanceTimersByTimeAsync(5_000);

        expect(closed).toEqual([]);
    });
});

/** Two stand-ins for ioredis connections: events, and a `publish` that records what was sent. */
function redisPair(): { publisher: EventEmitter & { sent: Buffer[] }; subscriber: EventEmitter } {
    const publisher = Object.assign(new EventEmitter(), {
        sent: [] as Buffer[],
        publish(_channel: string, message: Buffer) {
            publisher.sent.push(message);
            return Promise.resolve(1);
        }
    });
    return { publisher, subscriber: new EventEmitter() };
}

/** A bus frame as the wire carries one: a length-prefixed JSON header and no payload. */
function frame(origin: string, topic: string, header: Record<string, unknown>): Buffer {
    const json = Buffer.from(JSON.stringify({ origin, topic, header }));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(json.length);
    return Buffer.concat([length, json]);
}

function headerOf(message: Buffer): Record<string, unknown> {
    const length = message.readUInt32BE(0);
    return (JSON.parse(message.subarray(4, 4 + length).toString("utf8")) as { header: Record<string, unknown> }).header;
}

describe("the Redis bus's gap", () => {
    function bus(): { bus: RedisBus; publisher: ReturnType<typeof redisPair>["publisher"]; subscriber: EventEmitter } {
        const { publisher, subscriber } = redisPair();
        const Ctor = RedisBus as unknown as new (...args: unknown[]) => RedisBus;
        return { bus: new Ctor(publisher, subscriber, log, "instance-under-test"), publisher, subscriber };
    }

    it("says when its own connection was lost, and tells the other instances for how long", async () => {
        const { bus: under, publisher, subscriber } = bus();
        const gaps: BusGap[] = [];
        under.onGap((gap) => gaps.push(gap));

        const lostAt = Date.now();
        subscriber.emit("close");
        await vi.advanceTimersByTimeAsync(4_000);
        // ioredis closes again on every failed attempt; the outage began at the first.
        subscriber.emit("close");
        await vi.advanceTimersByTimeAsync(4_000);
        subscriber.emit("ready");
        await vi.advanceTimersByTimeAsync(300);

        expect(gaps).toEqual([{ since: lostAt }]);
        expect(headerOf(publisher.sent.at(-1)!)).toEqual({ lostMs: 8_000 });
    });

    it("takes another instance's gap as a duration on this clock, the earliest of a burst", async () => {
        const { bus: under, subscriber } = bus();
        const gaps: BusGap[] = [];
        under.onGap((gap) => gaps.push(gap));

        const now = Date.now();
        subscriber.emit("messageBuffer", Buffer.from("note:bus"), frame("other", "bus.gap", { lostMs: 30_000 }));
        subscriber.emit("messageBuffer", Buffer.from("note:bus"), frame("third", "bus.gap", { lostMs: 12_000 }));
        // An older build says nothing about when; it does not erase what the others said.
        subscriber.emit("messageBuffer", Buffer.from("note:bus"), frame("older", "bus.gap", {}));
        await vi.advanceTimersByTimeAsync(300);

        expect(gaps).toEqual([{ since: now - 30_000 }]);
    });

    it("cannot say when, when nobody told it", async () => {
        const { bus: under, subscriber } = bus();
        const gaps: BusGap[] = [];
        under.onGap((gap) => gaps.push(gap));

        subscriber.emit("messageBuffer", Buffer.from("note:bus"), frame("older", "bus.gap", { lostMs: "soon" }));
        await vi.advanceTimersByTimeAsync(300);

        expect(gaps).toEqual([{ since: undefined }]);
    });
});
