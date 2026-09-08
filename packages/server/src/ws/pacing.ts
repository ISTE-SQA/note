import type { Connection } from "./gateway.js";
import type { Logger } from "../logger.js";

/**
 * How a push paces itself against one socket (ADR 0137).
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

/** How long one peer has been silent, carried across the frames of one push. Start it at `{ since: 0 }`. */
export interface Quiet {
    since: number;
}

/**
 * Waits for the peer to say it has read what was sent, or says it has given up.
 *
 * **A WebSocket ping, and the pong is the acknowledgement.** A pong is returned only after the peer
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
 * asking again is one frame.
 */
export async function acknowledged(connection: Connection, quiet: Quiet, log: Logger, what: string): Promise<boolean> {
    const socket = connection.socket;
    if (socket.readyState !== socket.OPEN) {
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
            socket.off("pong", onPong);
            socket.off("close", onClose);
            resolve(value);
        };
        const onPong = () => done(true);
        const onClose = () => done(false);
        /*
         * The gateway's heartbeat pings this socket too, and its pongs land here as well — which is
         * harmless and slightly helpful: either way the peer has read up to that point, which is the
         * only thing being asked. Listening rather than owning the ping is what keeps the two
         * mechanisms from having to know about each other.
         */
        const timer = setTimeout(() => done(false), ackTimeoutMs);
        socket.on("pong", onPong);
        socket.on("close", onClose);
        socket.ping();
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
