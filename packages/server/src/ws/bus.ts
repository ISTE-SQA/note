import { Redis } from "ioredis";
import type { Config } from "../config.js";
import type { Logger } from "../logger.js";

/**
 * Cross-instance fan-out. Two browsers editing the same container may be attached to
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

/**
 * Called when this instance may have missed messages, or may have failed to deliver its own.
 *
 * Redis pub/sub delivers **at most once**: a message published while a subscriber's connection is
 * down is not queued for it, and one this instance published while its own connection was down is
 * gone. Neither shows up anywhere — the bus is a cache invalidator and nothing acknowledges it — so
 * the listener's job is to go back to the source of truth: `SyncHub` re-reads every resident
 * document from the log, and asks every person's socket to reconnect and catch up on the rest — rows,
 * nudges, notifications and agent frames, which no log here replays to a socket that stayed open
 * (2026-12-14). The chaos harness (`bus-down`, `redis-restart`) is where its
 * absence showed: an instance whose Redis link was reset for eight seconds served its tabs a replica
 * missing those seconds until it was restarted.
 */
export type GapListener = (gap: BusGap) => void;

/**
 * What a gap knows about itself: **since when** messages may have gone missing, on this process's own
 * clock (`Date.now()`), and `undefined` when nobody can say — an instance of an older build announcing
 * its gap without it. The earliest of the gaps a debounce gathered into one.
 *
 * A reader who resumes from a position it held *before* this catches up on everything the gap lost
 * (`wsCloseCodes.resync`); one that resumes from its last position catches up on the gap only when
 * the gap was shorter than the change feed's settle window, which every position already lags by.
 */
export interface BusGap {
    since: number | undefined;
}

export interface Bus {
    publish(topic: string, header: Record<string, unknown>, payload?: Uint8Array): void;
    subscribe(listener: BusListener): () => void;
    /** See {@link GapListener}. Fired on this instance's reconnect and on any other instance's. */
    onGap(listener: GapListener): () => void;
    close(): Promise<void>;
    readonly instanceId: string;
}

const channel = "note:bus";

/**
 * The no-op bus, used when Redis is unreachable. A single instance still works perfectly — it simply
 * cannot be scaled horizontally — and that is a far better failure than refusing to start. Since the
 * bus only ever addresses *other* instances, publishing to nobody is exactly right here.
 */
class LocalBus implements Bus {
    readonly instanceId = `local-${Math.random().toString(36).slice(2, 10)}`;
    private readonly listeners = new Set<BusListener>();

    publish(): void {
        // Intentionally empty; see the class comment.
    }

    subscribe(listener: BusListener): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    /** There is nobody to miss anything from. */
    onGap(): () => void {
        return () => undefined;
    }

    async close(): Promise<void> {
        this.listeners.clear();
    }
}

/** The bus's own topic: "I was cut off; anything I published meanwhile may not have reached you". */
const gapTopic = "bus.gap";
/** Both connections come back within moments of each other; one resync covers both. */
const gapDebounceMs = 250;

/**
 * When the gap another instance announced began, on this clock: `lostMs` is a duration because two
 * instances' clocks need not agree, and a header that does not carry a sane one cannot say.
 */
function gapSince(header: Record<string, unknown>, now: number): number | undefined {
    const lostMs = header.lostMs;
    return typeof lostMs === "number" && Number.isFinite(lostMs) && lostMs >= 0 ? now - lostMs : undefined;
}

/** The {@link Bus} over Redis pub/sub, with a resync signal when a connection drops and returns. */
export class RedisBus implements Bus {
    readonly instanceId: string;
    private readonly listeners = new Set<BusListener>();
    private readonly gapListeners = new Set<GapListener>();
    private gapTimer: ReturnType<typeof setTimeout> | undefined;
    /** The earliest `since` of the gaps the pending debounce has gathered. See {@link BusGap}. */
    private gapSince: number | undefined;
    /** When each connection was lost, until it is back: the start of the gap it will report. */
    private readonly downSince = new Map<Redis, number>();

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
            if (decoded.topic === gapTopic) {
                this.gap(gapSince(decoded.header, Date.now()));
                return;
            }
            for (const listener of this.listeners) {
                listener(decoded);
            }
        });
        // `ready` fires again after every reconnect (and ioredis re-subscribes before it does).
        // The first one happened inside `connect`, before these were attached.
        for (const connection of [publisher, subscriber]) {
            // The first `close` of an outage is when it began; ioredis closes again on every failed
            // attempt to come back, and those must not move it.
            connection.on("close", () => {
                if (!this.downSince.has(connection)) {
                    this.downSince.set(connection, Date.now());
                }
            });
            connection.on("ready", () => {
                const since = this.downSince.get(connection);
                this.downSince.delete(connection);
                this.log.warn("the bus reconnected; resyncing what it may have dropped");
                this.gap(since);
                // A duration rather than an instant: the other instances' clocks need not agree with this one.
                this.publish(gapTopic, since === undefined ? {} : { lostMs: Math.max(0, Date.now() - since) });
            });
        }
    }

    /** One gap, told to the listeners once the burst it came in has passed; `since` is the earliest heard. */
    private gap(since: number | undefined): void {
        if (since !== undefined) {
            this.gapSince = Math.min(this.gapSince ?? since, since);
        }
        clearTimeout(this.gapTimer);
        this.gapTimer = setTimeout(() => {
            this.gapTimer = undefined;
            const gap: BusGap = { since: this.gapSince };
            this.gapSince = undefined;
            for (const listener of this.gapListeners) {
                listener(gap);
            }
        }, gapDebounceMs);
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

    onGap(listener: GapListener): () => void {
        this.gapListeners.add(listener);
        return () => this.gapListeners.delete(listener);
    }

    async close(): Promise<void> {
        this.listeners.clear();
        this.gapListeners.clear();
        clearTimeout(this.gapTimer);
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
