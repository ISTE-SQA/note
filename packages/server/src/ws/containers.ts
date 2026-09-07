import type { Container, SyncContainers } from "@note/protocol";
import type { Connection, ConnectionRegistry } from "./gateway.js";
import type { ChangeFeed } from "../containers/changes.js";
import type { ContainerService, ContainerChangeEvent } from "../containers/service.js";
import type { AclService } from "../containers/acl.js";
import type { Logger } from "../logger.js";

/**
 * Containers, pushed (ADR 0137).
 *
 * ### What this replaces
 *
 * A client used to find out about a container by asking, and it asked constantly: a listing per level
 * to draw a tree, a re-fetch per `containerChanged` nudge, four requests per container to fill an
 * offline copy. The nudge is the shape of the old design in one frame — it says that *something*
 * about a container changed and nothing about what, so every receiver answers it with a request.
 *
 * Here the server sends the row. A client says once, per connection, where it stands; the server
 * pushes until it is level and then keeps pushing as things change. Both arrive as the same frame, so
 * a receiver has one code path and never has to know whether a row came because it asked.
 *
 * ### The two questions behind one frame
 *
 * `since: 0` is "I hold nothing" and is answered from the ACL-scoped scan (ADR 0136); anything else
 * is a watermark and is answered from the change feed (ADR 0124). They are genuinely different
 * questions — one is scoped by what this reader can read, the other by the instance's clock — and
 * which one applies is not something a client is in a position to know. It says where it stands and
 * the server picks.
 *
 * ### Backpressure, which this codebase did not have
 *
 * Every other send in the platform is fire-and-forget, and that was safe because the only high-rate
 * producer was a human typing. A server that fans a whole workspace out over the same socket breaks
 * that assumption: without a bound, the entire copy is written into the send buffer as fast as the
 * loop can run, and every CRDT delta queued behind it waits for the buffer to drain.
 *
 * ### The bound is an acknowledgement, because `bufferedAmount` is not one
 *
 * This watched {@link WebSocket.bufferedAmount} against a 64 KiB ceiling, and the reasoning was that
 * whatever is in the buffer is what a keystroke has to get behind. **Measured, that number never
 * moved.** A copy of about five megabytes to a client on a 100 KB/s link took 51 seconds, and across
 * the whole of it `bufferedAmount` read `0` and the loop never waited once — while a `ping` on the
 * same socket took **35 seconds** to come back, against 5 ms on an idle one.
 *
 * The reason is that `bufferedAmount` counts what *this process* has queued, and this process had
 * queued nothing: the kernel's send buffer accepted every write. Megabytes sit there, beneath
 * anything the library can see, and only once the kernel pushes back does Node begin to buffer and
 * the number begin to mean something. On loopback that threshold is several megabytes; on a real
 * link it is smaller, and either way it is not a latency budget anybody chose.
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
 * How long the push will wait for a socket that never acknowledges before giving up on it.
 *
 * A client that has stopped reading is not distinguishable from a slow one except by how long it goes
 * on doing it. Ending the push rather than the socket is deliberate: the client still has whatever it
 * applied, its watermark is its own, and asking again is one frame.
 */
const drainGiveUpMs = 60_000;

/** Containers per frame. Small enough that one frame is far below the socket's 8 MiB `maxPayload`. */
const rowsPerFrame = 200;

/**
 * Rows read from the source per round — the route's own ceiling.
 *
 * This used to be the *whole* argument for reading a thousand at a time: `firstCopy` derived the
 * readable set on every page, so the page size bought that fixed cost back and 500 meant paying it
 * twenty-one times instead of ten. The set is now derived once per copy, so the per-page read is
 * proportional to the page and the choice is no longer load-bearing — what remains is one round trip
 * and one settle per page rather than two. 1,000 is `firstCopyQuerySchema`'s cap, kept the same here
 * so the socket and the HTTP walk ask for the same thing.
 */
const rowsPerRead = 1000;

/** A bound on one catch-up, so a client that is impossibly far behind cannot pin a connection. */
const maxRounds = 2_000;

export class ContainerPush {
    constructor(
        private readonly registry: ConnectionRegistry,
        private readonly feed: ChangeFeed,
        private readonly containers: ContainerService,
        private readonly acl: AclService,
        private readonly log: Logger
    ) {}

    /**
     * Catches one connection up, in batches, and says when it is level.
     *
     * Runs outside the socket's ordered chain (see `gateway.ts`): it is minutes of work for a first
     * copy, and a heartbeat, a subscribe or an edit must not queue behind it. Nothing it does depends
     * on the order of other frames — every batch is an upsert keyed by id.
     */
    async catchUp(connection: Connection, since: number): Promise<void> {
        const userId = connection.principal.userId;
        const started = Date.now();
        let sent: number;

        try {
            sent =
                since === 0
                    ? await this.pushEverything(connection, userId)
                    : await this.pushChanges(connection, userId, since);
        } catch (error) {
            // A push that fails is a client that stays where it was: its watermark only moves with a
            // batch it received, so the next connection asks the same question and gets the rest.
            this.log.warn({ err: error, userId }, "a container push did not finish");
            return;
        }
        this.log.info({ userId, since, rows: sent, ms: Date.now() - started }, "pushed containers to a client");
    }

    /**
     * A container changed: send the row to everyone who may see it, with **their** permission on it.
     *
     * One resolution per user rather than per socket, as the nudge fan-out already does — a person
     * with four tabs open costs one walk. What cannot be shared is the *frame*: `permission` belongs
     * to the reader, so two people looking at the same container are sent two different rows. That is
     * the one thing a container push cannot do that a CRDT fan-out can, and it is why this groups by
     * user instead of encoding once.
     */
    async announce(event: ContainerChangeEvent): Promise<void> {
        const connections = this.registry.all();
        if (connections.length === 0) {
            return;
        }
        const byUser = new Map<string, Connection[]>();
        for (const connection of connections) {
            const list = byUser.get(connection.principal.userId);
            if (list) {
                list.push(connection);
            } else {
                byUser.set(connection.principal.userId, [connection]);
            }
        }

        for (const [userId, sockets] of byUser) {
            let row: Container | undefined;
            try {
                row = await this.containers.get(userId, event.containerId);
            } catch {
                // Not readable by this account, or gone. Either way there is no row to send, and a
                // reader that holds one finds out it is gone from the removals on its next catch-up.
                continue;
            }
            const frame = this.frame({ rows: [row], watermark: 0, complete: true });
            for (const socket of sockets) {
                socket.sendRaw(frame);
            }
        }
    }

    // --- internals --------------------------------------------------------------------------------

    /** Everything this reader can read, from the ACL-scoped scan (ADR 0136). */
    private async pushEverything(connection: Connection, userId: string): Promise<number> {
        let after: string | undefined;
        let watermark: number | undefined;
        const quiet = { since: 0 };
        let sent = 0;

        for (let round = 0; round < maxRounds; round += 1) {
            const page = await this.feed.firstCopy(userId, after, rowsPerRead);
            // Read once, from the first page, and repeated on every frame: anything that changes
            // during the copy is then delivered again by the feed rather than falling in the gap.
            watermark ??= page.now;
            const last = page.nextCursor === null;

            for (const [index, batch] of chunk(page.rows, rowsPerFrame).entries()) {
                const lastOfPage = index === Math.ceil(page.rows.length / rowsPerFrame) - 1;
                connection.sendRaw(this.frame({ rows: batch, watermark, complete: last && lastOfPage }));
                sent += batch.length;
                // After the frame, not before it: what is being bounded is what is in flight.
                if (!(await this.acknowledged(connection, quiet))) {
                    return sent;
                }
            }
            // A page with nothing in it still has to be answered, or a reader with nothing readable
            // waits for a `complete` that never comes.
            if (page.rows.length === 0) {
                connection.sendRaw(this.frame({ rows: [], watermark, complete: last }));
            }
            if (last) {
                return sent;
            }
            after = page.nextCursor ?? undefined;
        }
        return sent;
    }

    /** What has changed since a watermark, from the feed (ADR 0124, 0134). */
    private async pushChanges(connection: Connection, userId: string, since: number): Promise<number> {
        let watermark = since;
        let sent = 0;
        const quiet = { since: 0 };

        for (let round = 0; round < maxRounds; round += 1) {
            const changes = await this.feed.since(userId, watermark, rowsPerRead);
            watermark = changes.watermark;
            const rows = changes.rows.map((change) => change.container);

            const batches = chunk(rows, rowsPerFrame);
            for (const [index, batch] of batches.entries()) {
                const lastOfPage = index === batches.length - 1;
                connection.sendRaw(
                    this.frame({
                        rows: batch,
                        // Removals and documents ride the last frame of the page: they are ids, they
                        // are few, and splitting them across frames would mean a reader could apply
                        // half a page's deletions and none of its rows.
                        ...(lastOfPage && { removed: changes.removed, documents: changes.documents }),
                        watermark,
                        complete: changes.complete && lastOfPage
                    })
                );
                sent += batch.length;
                if (!(await this.acknowledged(connection, quiet))) {
                    return sent;
                }
            }
            if (batches.length === 0) {
                connection.sendRaw(
                    this.frame({
                        rows: [],
                        removed: changes.removed,
                        documents: changes.documents,
                        watermark,
                        complete: changes.complete
                    })
                );
            }
            if (changes.complete) {
                return sent;
            }
        }
        return sent;
    }

    private frame(parts: {
        rows: Container[];
        removed?: string[];
        documents?: { containerId: string; kind: "content" | "tree" }[];
        watermark: number;
        complete: boolean;
    }): SyncContainers {
        return {
            channel: "sync",
            type: "containers",
            rows: parts.rows,
            removed: parts.removed ?? [],
            documents: parts.documents ?? [],
            watermark: parts.watermark,
            complete: parts.complete
        };
    }

    /**
     * Waits for the peer to say it has read what was sent, or says it has given up.
     *
     * **A WebSocket ping, and the pong is the acknowledgement.** A pong is returned only after the
     * peer has read the ping, and a ping is read only after everything sent before it — so a pong is
     * proof that the previous frame has left the wire and been taken in. Nothing in this repository
     * can learn that any other way: `bufferedAmount` is this process's own queue, and the kernel's
     * send buffer sits underneath it holding megabytes that no API here exposes. See the class
     * comment for what that cost when this was a `bufferedAmount` ceiling.
     *
     * Using the protocol's own ping rather than a frame of ours is what makes this work against every
     * client that already exists: answering a ping is the runtime's job, not the application's, so
     * there is nothing to negotiate and nothing an older peer can fail to implement.
     *
     * Returns false when the socket has closed or has not answered for {@link drainGiveUpMs}, and the
     * caller stops pushing rather than closing the socket: what the client has applied is still good,
     * and asking again is one frame.
     */
    private async acknowledged(connection: Connection, quiet: { since: number }): Promise<boolean> {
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
             * The gateway's heartbeat pings this socket too, and its pongs land here as well — which
             * is harmless and slightly helpful: either way the peer has read up to that point, which
             * is the only thing being asked. Listening rather than owning the ping is what keeps the
             * two mechanisms from having to know about each other.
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
         * {@link drainGiveUpMs} is a socket that is open and dead, and carrying on would hold this
         * loop for hours against a client that will never read any of it. So the silence is timed
         * from when it started rather than counted per ping.
         */
        quiet.since ||= Date.now();
        if (Date.now() - quiet.since > drainGiveUpMs) {
            this.log.warn(
                { userId: connection.principal.userId },
                "a socket stopped acknowledging; abandoning the container push"
            );
            return false;
        }
        this.log.info(
            { userId: connection.principal.userId },
            "a socket is slow to acknowledge; pacing the container push"
        );
        return true;
    }
}

function chunk<T>(items: readonly T[], size: number): T[][] {
    const chunks: T[][] = [];
    for (let at = 0; at < items.length; at += size) {
        chunks.push(items.slice(at, at + size));
    }
    return chunks;
}
