import { WebSocket } from "ws";
import type { Logger } from "../../logger.js";
import type { GatewayTiming } from "./timing.js";

/**
 * The deadlines on the socket to the server: the heartbeat that notices it has gone silent, and the
 * limit on an attempt being welcomed (see `timing.ts` for why each exists).
 *
 * A module of its own because it is one concern with its own state — three timers and the time the
 * socket last spoke — and because the subtle part, judging a deadline on time this process could
 * have listened, is the same for both and has nothing to do with what the frames say.
 */

/** What the deadlines ask of the gateway: its clocks, its log, and the socket they are judging. */
export interface WatchedSocket {
    readonly timing: GatewayTiming;
    readonly log: Logger;
    /** The gateway's socket now; a deadline armed on an earlier one judges nothing. */
    current(): WebSocket | undefined;
    /** Whether that socket has been welcomed. */
    ready(): boolean;
    /** Gives the socket up without waiting for it to agree, and schedules the next attempt. */
    abandon(): void;
}

/** The heartbeat and the open deadline of one gateway's socket to the server. */
export class UpstreamWatchdog {
    private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    private pongTimer: ReturnType<typeof setTimeout> | undefined;
    /** When the upstream last sent anything at all. See {@link judged}. */
    private lastInboundAt = 0;
    private openTimer: ReturnType<typeof setTimeout> | undefined;

    constructor(private readonly link: WatchedSocket) {}

    /** Whether the heartbeat is running, for `SyncGateway.diagnostics`. */
    get heartbeatRunning(): boolean {
        return this.heartbeatTimer !== undefined;
    }

    /** Whether a ping is waiting for an answer, for `SyncGateway.diagnostics`. */
    get awaitingPong(): boolean {
        return this.pongTimer !== undefined;
    }

    /** The upstream said something: the heartbeat's deadline is disarmed and the silence starts again. */
    heard(): void {
        // Anything at all, not only a pong: what the heartbeat asks is whether this socket still
        // carries traffic, and a frame is a better answer than the one it was going to ask for.
        clearTimeout(this.pongTimer);
        this.pongTimer = undefined;
        this.lastInboundAt = Date.now();
    }

    /**
     * Ping, and treat silence as a dead socket.
     *
     * The protocol's own `ping`/`pong` rather than the WebSocket ones, and deliberately: a `ws` ping
     * is answered by whatever terminates the connection, which on the way to a forwarded port or a
     * tunnel is not the server. What this needs to know is whether *the platform* is still on the
     * other end, and only a frame it wrote can say so.
     */
    startHeartbeat(): void {
        this.stopHeartbeat();
        this.heartbeatTimer = setInterval(() => {
            const upstream = this.link.current();
            if (upstream?.readyState !== WebSocket.OPEN) {
                return;
            }
            upstream.send(JSON.stringify({ channel: "system", type: "ping" }));
            // Armed, never re-armed by a ping: a deadline the next ping resets is a deadline that can
            // never fire. Only an inbound frame disarms it. The client's version carries the same
            // note, and for the same reason — it cost a heartbeat that detected nothing.
            if (!this.pongTimer) {
                this.armPongTimer(upstream, this.link.timing.pongTimeoutMs);
            }
        }, this.link.timing.heartbeatMs);
        this.heartbeatTimer.unref?.();
    }

    /** Stops the heartbeat and disarms its deadline. */
    stopHeartbeat(): void {
        clearInterval(this.heartbeatTimer);
        clearTimeout(this.pongTimer);
        this.heartbeatTimer = undefined;
        this.pongTimer = undefined;
    }

    /**
     * Arms the deadline on a new attempt being welcomed, replacing any earlier one.
     *
     * Covers both halves of an attempt that goes nowhere: a connection that never opens, and one
     * that opens and is never welcomed. Disarmed by the welcome, which is the only thing that
     * makes this socket useful.
     */
    armOpen(socket: WebSocket): void {
        clearTimeout(this.openTimer);
        this.armOpenTimer(socket, this.link.timing.openTimeoutMs);
    }

    /** Disarms the deadline on the attempt being welcomed. */
    disarmOpen(): void {
        clearTimeout(this.openTimer);
        this.openTimer = undefined;
    }

    /** Every deadline off: the heartbeat, then the open deadline. */
    stop(): void {
        this.stopHeartbeat();
        this.disarmOpen();
    }

    /** The heartbeat's deadline. See {@link judged} for why it does not simply fire. */
    private armPongTimer(socket: WebSocket, ms: number): void {
        const armedAt = Date.now();
        this.pongTimer = setTimeout(() => {
            this.judged(socket, armedAt, ms, () => this.pongTimer !== undefined && this.lastInboundAt < armedAt, {
                rearm: (remaining) => this.armPongTimer(socket, remaining),
                expire: () => {
                    this.link.log.warn("no answer from the server socket; treating it as gone");
                    this.link.abandon();
                }
            });
        }, ms);
        this.pongTimer.unref?.();
    }

    /** The deadline on an attempt being welcomed. See {@link judged}. */
    private armOpenTimer(socket: WebSocket, ms: number): void {
        const armedAt = Date.now();
        this.openTimer = setTimeout(() => {
            this.judged(socket, armedAt, ms, () => !this.link.ready(), {
                rearm: (remaining) => this.armOpenTimer(socket, remaining),
                expire: () => {
                    this.link.log.warn(
                        { waitedMs: Date.now() - armedAt },
                        "the server never welcomed this app; giving up on the socket"
                    );
                    this.link.abandon();
                }
            });
        }, ms);
        this.openTimer.unref?.();
    }

    /**
     * A deadline on the server, judged on time **this process could have listened**.
     *
     * Two things stand between a timer firing and a verdict, and each was a working socket dropped:
     *
     * - **The timer fired late.** The event loop was busy — a copy writing, a sweep — so the timer
     *   could not run on time, and neither could the socket be read: whatever the server said is
     *   still in the buffer. A deadline that fired more than {@link GatewayTiming.stallSlackMs} late
     *   is started again for the whole of its length, because the silence it measured was ours.
     * - **The answer is waiting to be read.** Timers run before the poll phase, so even an on-time
     *   timer can fire with a frame sitting unread. The verdict waits one `setImmediate` — after the
     *   poll phase — and is dropped if anything arrived.
     */
    private judged(
        socket: WebSocket,
        armedAt: number,
        ms: number,
        stillSilent: () => boolean,
        then: { rearm(ms: number): void; expire(): void }
    ): void {
        if (this.link.current() !== socket) {
            return;
        }
        const late = Date.now() - armedAt - ms;
        if (late > this.link.timing.stallSlackMs) {
            this.link.log.debug({ lateMs: late }, "a socket deadline fired late; this process was busy, waiting again");
            then.rearm(ms);
            return;
        }
        setImmediate(() => {
            if (this.link.current() === socket && stillSilent()) {
                then.expire();
            }
        });
    }
}
