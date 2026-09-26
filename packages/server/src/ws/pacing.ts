import { randomBytes } from "node:crypto";
import type { WebSocket } from "ws";
import type { Connection } from "./gateway.js";
import type { Logger } from "../logger.js";

/**
 * How a push paces itself against one socket (ADR 0103).
 *
 * Shared by the container push and the blob push, which is not tidiness: they run on the **same
 * socket**, at the same time, and a copy is only as considerate as its least considerate half. Two
 * copies of this would be two answers to "how much may be in flight", and the one that got it wrong
 * would be the one deciding.
 *
 * ### The bound is an acknowledgement, because `bufferedAmount` is not one
 *
 * This was a 64 KiB ceiling on {@link WebSocket.bufferedAmount}, on the reasoning that whatever is in
 * the buffer is what a keystroke has to get behind. **Measured, that number never moved.** A copy of
 * about five megabytes to a client on a 100 KB/s link took 51 seconds, and across the whole of it
 * `bufferedAmount` read `0` and the loop never waited once — while a `ping` on the same socket took
 * **35 seconds** to come back, against 5 ms on an idle one.
 *
 * The reason is that `bufferedAmount` counts what *this process* has queued, and this process had
 * queued nothing: the kernel's send buffer accepted every write. Megabytes sit there, beneath
 * anything the library can see, and only once the kernel pushes back does Node begin to buffer and
 * the number begin to mean something. On loopback that threshold is several megabytes; on a real link
 * it is smaller, and either way it is not a latency budget anybody chose.
 *
 * So the loop asks the **peer** instead. After each frame it sends a WebSocket ping and waits for the
 * pong, which is returned only after the peer has read everything sent before it — a genuine
 * end-to-end acknowledgement, in the protocol every client already implements, with no frame of ours
 * to negotiate. What can be ahead of a live frame is then one batch rather than a whole workspace.
 *
 * It is deliberately **not** a two-lane send queue. Live frames are sent synchronously by their own
 * paths, so the only thing that can delay one is bytes already in flight — which is exactly what this
 * bounds. A queue would add a scheduler to achieve what one round trip achieves by arithmetic.
 */

/**
 * How long to wait for the peer to acknowledge a frame before sending the next.
 *
 * Generous, because it is not a health check — the gateway's own heartbeat is that, and it runs on
 * the same pings. This only paces the copy: a peer that has not answered in this long is either very
 * slow or gone, and in both cases carrying on is the wrong thing for whatever else is on the socket.
 * A copy against a peer that never answers still completes, one batch per {@link ackTimeoutMs}.
 */
const ackTimeoutMs = 10_000;

/**
 * How long a push will wait for a socket that never acknowledges before giving up on it.
 *
 * A client that has stopped reading is not distinguishable from a slow one except by how long it goes
 * on doing it. Ending the push rather than the socket is deliberate: the client still has whatever it
 * applied, its watermark is its own, and asking again is one frame.
 */
const drainGiveUpMs = 60_000;

/**
 * The most this process will hold queued for one socket before it gives up on the peer.
 *
 * {@link acknowledged} is the bound a push lives by, and the module comment explains why
 * `bufferedAmount` could not be that bound: it reads zero while megabytes sit in the kernel. That is
 * an argument about a *lower* bound, and it says nothing against using the same number as an upper
 * one. Anything counted here is memory in this process, and a count this large means the kernel
 * buffer is full and the peer has stopped taking bytes — whatever its pongs say.
 *
 * It is the second bound, for the case the first cannot see: a peer that answers pings without
 * reading, or live frames that are not paced at all piling up behind one that has stopped. Before the
 * pings carried a payload, a client that wrote unsolicited pongs and never read was never paced and
 * never timed out, and the only ceiling left was the process's heap (security review 2026-09-17, M4).
 *
 * 32 MiB is far above anything an honest peer can make this process hold. A paced push leaves at most
 * one frame unacknowledged while the peer keeps up, and against a peer that is only slow it sends one
 * more per {@link ackTimeoutMs} until {@link drainGiveUpMs}: about seven frames of the blob push's
 * 256 KiB, and seven of the container push's 200-row pages, which together are a few megabytes. Live
 * frames are CRDT updates and presence, each bounded by the socket's 8 MiB `maxPayload` on the way in
 * and ordinarily a few hundred bytes. Four whole maximal frames still fit beneath this with room, and
 * only a socket that has stopped reading entirely gets near it.
 */
export const maxBufferedBytes = 32 * 1024 * 1024;

/**
 * Terminates a socket that has passed {@link maxBufferedBytes}, answering whether it did.
 *
 * Terminated rather than closed: a close handshake is a frame queued behind the 32 MiB this socket has
 * already not read, so it would never arrive, and the whole point is to give the memory back now.
 */
export function overfull(socket: WebSocket, log: Logger, userId: string | undefined): boolean {
    if (socket.bufferedAmount <= maxBufferedBytes) {
        return false;
    }
    log.warn({ userId, buffered: socket.bufferedAmount }, "a socket stopped reading; terminating it");
    socket.terminate();
    return true;
}

/**
 * How many pings to one socket are remembered while unanswered. Far above what an honest peer can
 * leave outstanding (a push waits on one at a time and gives up after {@link drainGiveUpMs}, the
 * heartbeat sends one per interval), and small enough that a peer answering none costs nothing.
 */
const outstandingPingsPerSocket = 64;

/**
 * The pings this server has sent one socket, and which of them the peer has answered.
 *
 * **A pong counts only if it carries a payload this server sent.** RFC 6455 lets a peer send a pong
 * nobody asked for, and before this every pong was taken as an acknowledgement: a client that stopped
 * reading and wrote a pong every few milliseconds was never paced and never timed out (security review
 * 2026-09-17, M4). A ping's payload is random bytes, and the only way to learn them is to read the
 * stream up to that ping — which is exactly the thing being asked. A counter would not do: it can be
 * predicted without reading anything.
 *
 * Browsers and the `ws` package echo the payload, as the RFC requires, so no client changes.
 *
 * **An answer to one ping answers every ping sent before it.** Pings are read in order, and the RFC
 * allows a peer that is behind to answer only the latest of several — so waiting for each nonce
 * individually would leave the earlier waiters hanging on pongs that are never coming.
 *
 * One per socket, shared by the heartbeat and both pushes, so that each counts the others' answers:
 * any of them is proof the peer has read that far.
 */
export class Pings {
    /** Hex nonce to whatever is waiting on it, oldest first. */
    private readonly outstanding = new Map<string, (() => void)[]>();
    /** Whether any ping has been answered since the heartbeat last asked. */
    private heard = true;

    constructor(private readonly socket: WebSocket) {
        socket.on("pong", (data: Buffer) => this.answered(data));
    }

    /** Pings with a fresh nonce, calling `onAnswer` once the peer has answered it or a later one. */
    send(onAnswer?: () => void): void {
        const nonce = randomBytes(16);
        const key = nonce.toString("hex");
        if (this.outstanding.size >= outstandingPingsPerSocket) {
            // The oldest is forgotten. Whoever waits on it times out, which is what a peer this far
            // behind deserves anyway.
            const oldest = this.outstanding.keys().next().value;
            if (oldest !== undefined) {
                this.outstanding.delete(oldest);
            }
        }
        this.outstanding.set(key, onAnswer ? [onAnswer] : []);
        this.socket.ping(nonce);
    }

    /**
     * The heartbeat's question: has the peer answered anything since last time? Asks again either way,
     * so the next beat has something to be answered.
     */
    beat(): boolean {
        if (!this.heard) {
            return false;
        }
        this.heard = false;
        this.send();
        return true;
    }

    private answered(data: Buffer): void {
        const key = Buffer.isBuffer(data) ? data.toString("hex") : "";
        if (!this.outstanding.has(key)) {
            // Unsolicited, or a nonce already settled. Proof of nothing.
            return;
        }
        this.heard = true;
        for (const [pending, waiters] of this.outstanding) {
            this.outstanding.delete(pending);
            for (const waiter of waiters) {
                waiter();
            }
            if (pending === key) {
                break;
            }
        }
    }
}

const pingsBySocket = new WeakMap<WebSocket, Pings>();

/** The one {@link Pings} for this socket. */
export function pingsOf(socket: WebSocket): Pings {
    let pings = pingsBySocket.get(socket);
    if (!pings) {
        pings = new Pings(socket);
        pingsBySocket.set(socket, pings);
    }
    return pings;
}

/** How long one peer has been silent, carried across the frames of one push. Start it at `{ since: 0 }`. */
export interface Quiet {
    since: number;
}

/**
 * Waits for the peer to say it has read what was sent, or says it has given up.
 *
 * **A WebSocket ping, and the pong carrying its payload is the acknowledgement.** A pong is returned only after the peer
 * has read the ping, and a ping is read only after everything sent before it — so a pong is proof
 * that the previous frame has left the wire and been taken in. Nothing in this repository can learn
 * that any other way; see the module comment for what the alternative cost.
 *
 * Using the protocol's own ping rather than a frame of ours is what makes this work against every
 * client that already exists: answering a ping is the runtime's job, not the application's, so there
 * is nothing to negotiate and nothing an older peer can fail to implement.
 *
 * Returns false when the socket has closed or has not answered for {@link drainGiveUpMs}, and the
 * caller stops pushing rather than closing the socket: what the client has applied is still good, and
 * asking again is one frame. Also false, with the socket terminated, when it holds more than
 * {@link maxBufferedBytes} — that is not a slow peer but one that has stopped reading.
 */
export async function acknowledged(connection: Connection, quiet: Quiet, log: Logger, what: string): Promise<boolean> {
    const socket = connection.socket;
    if (socket.readyState !== socket.OPEN) {
        return false;
    }
    // Checked before asking rather than after: the question is whether the frame just sent has made
    // this socket too expensive to keep, and a peer this far behind is not going to answer in time.
    if (overfull(socket, log, connection.principal.userId)) {
        return false;
    }

    const answered = await new Promise<boolean>((resolve) => {
        let settled = false;
        const done = (value: boolean) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            socket.off("close", onClose);
            resolve(value);
        };
        const onClose = () => done(false);
        const timer = setTimeout(() => done(false), ackTimeoutMs);
        socket.on("close", onClose);
        /*
         * Resolved by an answer to *this* ping or to a later one, and by nothing else — see {@link
         * Pings}. The heartbeat's pings share the tracker, so a heartbeat ping sent after this one and
         * answered first settles it too, which is right: the peer has read past this point either way.
         */
        pingsOf(socket).send(() => done(true));
    });

    if (answered) {
        quiet.since = 0;
        return socket.readyState === socket.OPEN;
    }
    if (socket.readyState !== socket.OPEN) {
        return false;
    }
    /*
     * **Slow is not gone, and the two need telling apart.**
     *
     * One unanswered ping is a peer on a bad link, and it still deserves its copy — one batch per
     * {@link ackTimeoutMs}, which is slow but finishes. A peer that has answered nothing for
     * {@link drainGiveUpMs} is a socket that is open and dead, and carrying on would hold this loop
     * for hours against a client that will never read any of it. So the silence is timed from when it
     * started rather than counted per ping.
     */
    quiet.since ||= Date.now();
    if (Date.now() - quiet.since > drainGiveUpMs) {
        log.warn({ userId: connection.principal.userId, push: what }, "a socket stopped acknowledging; abandoning it");
        return false;
    }
    log.info({ userId: connection.principal.userId, push: what }, "a socket is slow to acknowledge; pacing the push");
    return true;
}
