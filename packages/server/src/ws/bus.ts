import { Redis } from "ioredis";
import type { Config } from "../config.js";
import type { Logger } from "../logger.js";

/**
 * Cross-instance fan-out (Note.md §4). Two browsers editing the same container may be attached to
 * different server processes, so every broadcast goes through here rather than straight to the local
 * socket list.
 *
 * Messages are framed exactly like the WebSocket binary frames: a JSON header and an optional binary
 * payload. That keeps one encoding in the system instead of two.
 *
 * **The bus carries messages to *other* instances only.** A publisher has already delivered to its own
 * sockets by the time it publishes — that is what keeps a keystroke off the Redis round trip — so
 * `publish` never calls this instance's own listeners. Doing both would deliver every update twice.
 */
export interface BusMessage {
    /** The instance that published it, so the publisher can ignore its own echo. */
    origin: string;
    topic: string;
    header: Record<string, unknown>;
    payload?: Uint8Array;
}

export type BusListener = (message: BusMessage) => void;

export interface Bus {
    publish(topic: string, header: Record<string, unknown>, payload?: Uint8Array): void;
    subscribe(listener: BusListener): () => void;
    close(): Promise<void>;
    readonly instanceId: string;
}

const channel = "note:bus";

/**
 * The no-op bus, used when Redis is unreachable. A single instance still works perfectly — it simply
 * cannot be scaled horizontally — and that is a far better failure than refusing to start. Since the
 * bus only ever addresses *other* instances, publishing to nobody is exactly right here.
 */
export class LocalBus implements Bus {
    readonly instanceId = `local-${Math.random().toString(36).slice(2, 10)}`;
    private readonly listeners = new Set<BusListener>();

    publish(): void {
        // Intentionally empty; see the class comment.
    }

    subscribe(listener: BusListener): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    async close(): Promise<void> {
        this.listeners.clear();
    }
}

export class RedisBus implements Bus {
    readonly instanceId: string;
    private readonly listeners = new Set<BusListener>();

    private constructor(
        private readonly publisher: Redis,
        private readonly subscriber: Redis,
        private readonly log: Logger,
        instanceId: string
    ) {
        this.instanceId = instanceId;
        // Binary channel: ioredis only hands back Buffers on the *Buffer variants of the events.
        this.subscriber.on("messageBuffer", (_channel: Buffer, message: Buffer) => {
            const decoded = decode(message);
            if (!decoded || decoded.origin === this.instanceId) {
                return;
            }
            for (const listener of this.listeners) {
                listener(decoded);
            }
        });
    }

    static async connect(config: Config, log: Logger, instanceId: string): Promise<Bus> {
        // Built outside the `try` so the fallback can put them down again: a client whose `connect()`
        // rejected goes on retrying in the background for ever otherwise, and an instance that has
        // fallen back to the local bus is not using them for anything.
        const publisher = new Redis(config.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 2 });
        const subscriber = new Redis(config.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 2 });
        try {
            // ioredis emits `error` as well as rejecting `connect()`, and an unhandled `error` on an
            // EventEmitter is a process-level crash in Node — so this is not only about the noise a
            // fallback prints. Falling back to the local bus is a supported outcome (below), and a
            // Redis that goes away *after* connecting must not take the API down with it; the
            // rejection and the client's own reconnect are what handle both. `BullJobs.connect`
            // does the same for the same reason.
            publisher.on("error", (err: unknown) => log.debug({ err }, "the bus publisher's connection errored"));
            subscriber.on("error", (err: unknown) => log.debug({ err }, "the bus subscriber's connection errored"));
            await Promise.all([publisher.connect(), subscriber.connect()]);
            await subscriber.subscribe(channel);
            log.info("connected to the Redis fan-out bus");
            return new RedisBus(publisher, subscriber, log, instanceId);
        } catch (error) {
            publisher.disconnect();
            subscriber.disconnect();
            log.warn({ err: error }, "Redis unavailable; falling back to an in-process bus (single instance only)");
            return new LocalBus();
        }
    }

    publish(topic: string, header: Record<string, unknown>, payload?: Uint8Array): void {
        const message: BusMessage = { origin: this.instanceId, topic, header, ...(payload && { payload }) };
        this.publisher.publish(channel, Buffer.from(encode(message))).catch((error: unknown) => {
            this.log.error({ err: error, topic }, "failed to publish to the bus");
        });
    }

    subscribe(listener: BusListener): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    async close(): Promise<void> {
        this.listeners.clear();
        await Promise.allSettled([this.publisher.quit(), this.subscriber.quit()]);
    }
}

function encode(message: BusMessage): Uint8Array {
    const headerBytes = new TextEncoder().encode(
        JSON.stringify({ origin: message.origin, topic: message.topic, header: message.header })
    );
    const payload = message.payload ?? new Uint8Array(0);
    const frame = new Uint8Array(4 + headerBytes.length + payload.length);
    new DataView(frame.buffer).setUint32(0, headerBytes.length);
    frame.set(headerBytes, 4);
    frame.set(payload, 4 + headerBytes.length);
    return frame;
}

function decode(buffer: Buffer): BusMessage | undefined {
    if (buffer.length < 4) {
        return undefined;
    }
    const headerLength = buffer.readUInt32BE(0);
    if (buffer.length < 4 + headerLength) {
        return undefined;
    }
    try {
        const parsed = JSON.parse(buffer.subarray(4, 4 + headerLength).toString("utf8")) as {
            origin: string;
            topic: string;
            header: Record<string, unknown>;
        };
        const payload = buffer.subarray(4 + headerLength);
        return { ...parsed, ...(payload.length > 0 && { payload: new Uint8Array(payload) }) };
    } catch {
        return undefined;
    }
}
