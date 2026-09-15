import type { Container, ContainerReference, FirstCopy, SyncContainers } from "@note/protocol";
import type { Connection, ConnectionRegistry } from "./gateway.js";
import type { ChangeFeed } from "../containers/changes.js";
import type { ContainerService, ContainerChangeEvent } from "../containers/service.js";
import type { AclService } from "../containers/acl.js";
import type { Logger } from "../logger.js";
import { acknowledged, type Quiet } from "./pacing.js";
import type { BlobPush } from "./blobs.js";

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
 * ### Backpressure
 *
 * Every other send in the platform is fire-and-forget, and that was safe because the only high-rate
 * producer was a human typing. A server that fans a whole workspace out over the same socket breaks
 * that assumption: without a bound, the entire copy is written into the send buffer as fast as the
 * loop can run, and every CRDT delta queued behind it waits for the buffer to drain. `pacing.ts` is
 * the bound and carries the measurement that decided its shape.
 */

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

/**
 * How much of the top of the tree goes out ahead of a first copy (ADR 0169): roots, and one page of
 * what is directly inside each. Bounds rather than targets — anything past them arrives with the copy,
 * which is where all of it used to be.
 */
const topRoots = 50;
const topChildren = 500;

export class ContainerPush {
    /**
     * Connections that asked for the files as well as the rows (ADR 0140).
     *
     * A `WeakSet` rather than a field on `Connection`, because it is one push's business and not the
     * gateway's: nothing else in the platform has any reason to know that this socket belongs to a
     * machine keeping an offline copy, and a socket that closes takes its membership with it.
     */
    private readonly wantsBlobs = new WeakSet<Connection>();

    /**
     * Connections with a catch-up running, and the one frame allowed to wait behind it (M3, the
     * 2026-09-08 protocol review).
     *
     * A catch-up is dispatched outside the socket's ordered chain, which is what keeps a first copy
     * from holding a keystroke behind it — and also meant nothing counted them. One connection
     * sending the frame in a loop bought a full `readableIds` descent, a page of `resolveMany` and a
     * listing query per page, per copy, all at once, on the one read path that has left the HTTP rate
     * limiter behind on purpose.
     *
     * So: one running, and at most one waiting. **Superseded rather than queued** — a copy is a
     * question about where the reader stands *now*, so the newest frame is the only one worth
     * answering and the ones it overtook are answered by it. That keeps the legitimate re-ask
     * working (turning "Everything" on mid-connection asks again, ADR 0140) without letting a client
     * stack copies up.
     */
    private readonly running = new WeakSet<Connection>();
    private readonly waiting = new WeakMap<Connection, { since: number; blobs: boolean; want: readonly string[] }>();

    constructor(
        private readonly registry: ConnectionRegistry,
        private readonly feed: ChangeFeed,
        private readonly containers: ContainerService,
        private readonly acl: AclService,
        private readonly log: Logger,
        /** Absent on an instance with no blob storage wired up, in which case nothing asks for bytes. */
        private readonly blobs?: BlobPush
    ) {}

    /**
     * Catches one connection up, in batches, and says when it is level.
     *
     * Runs outside the socket's ordered chain (see `gateway.ts`): it is minutes of work for a first
     * copy, and a heartbeat, a subscribe or an edit must not queue behind it. Nothing it does depends
     * on the order of other frames — every batch is an upsert keyed by id.
     *
     * One at a time per connection, with the newest frame superseding whatever was waiting — see
     * {@link running}. Outside the chain is not outside a bound.
     */
    async catchUp(connection: Connection, since: number, blobs = false, want: readonly string[] = []): Promise<void> {
        if (this.running.has(connection)) {
            this.waiting.set(connection, { since, blobs, want });
            return;
        }
        this.running.add(connection);
        try {
            await this.run(connection, since, blobs, want);
            for (;;) {
                const next = this.waiting.get(connection);
                if (!next) {
                    return;
                }
                this.waiting.delete(connection);
                await this.run(connection, next.since, next.blobs, next.want);
            }
        } finally {
            this.running.delete(connection);
            this.waiting.delete(connection);
        }
    }

    /** One catch-up, from the frame that asked for it. Bounded by {@link catchUp}, never called raw. */
    private async run(connection: Connection, since: number, blobs: boolean, want: readonly string[]): Promise<void> {
        const userId = connection.principal.userId;
        const started = Date.now();
        let sent: number;

        // Remembered before the copy rather than after it, so that a container changing *during* the
        // copy is announced with its files like every other change is.
        if (blobs && this.blobs) {
            this.wantsBlobs.add(connection);
        }

        try {
            // The account's private root is made on first use, and the copy is now that use: the shell
            // stopped asking `GET /api/containers/roots` (ADR 0141), which was the only other door a
            // person walks through. An account made by `seed:admin` or an invitation has no root until
            // then, and a tree with no root of its own stays a skeleton for ever. A new root's `rev`
            // is above any watermark, so the scan below — first copy or catch-up — carries it.
            await this.containers.ensureUserRoot(userId);
            // Before the scan, and never instead of it: these rows are in the copy anyway, and this
            // only decides that a client waiting to draw them does not wait for the rest first.
            await this.pushWanted(connection, userId, want, since);
            if (since === 0) {
                await this.pushTop(connection, userId);
            }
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
        if (event.change === "aclChanged") {
            /*
             * Before the early return below, and before anything is sent: a copy being served over
             * HTTP has no connection here at all, and the sets are what it pages from.
             *
             * This is the one funnel both halves of a change reach — the local one through
             * `containerService.onChange` and another instance's through `SyncHub.onContainerChanged`
             * — which is why the drop lives here rather than beside either of them. An instance that
             * did not make the revoke is exactly the one that must not go on answering from a set it
             * derived before it.
             */
            this.feed.forgetCopySets();
        }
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
                /*
                 * A container whose files changed is a container that changed — `BlobService` bumps
                 * the row for exactly this reason (ADR 0140) — so the listing rides the same event.
                 *
                 * Not awaited. This loop is the fan-out to *everybody* who may see the container, and
                 * a listing that had to be acknowledged before the next person was told would make
                 * one slow socket everybody else's problem. The listing is one frame either way.
                 */
                void this.announceBlobs(socket, [row], { since: 0 });
            }
        }
    }

    // --- internals --------------------------------------------------------------------------------

    /** Everything this reader can read, from the ACL-scoped scan (ADR 0136). */
    private async pushEverything(connection: Connection, userId: string): Promise<number> {
        let watermark: number | undefined;
        const quiet = { since: 0 };
        let sent = 0;

        /*
         * **The next page is read while this one is being sent.**
         *
         * The two halves of a copy are a database doing a recursive ACL scan and a socket waiting for
         * a peer to acknowledge each frame, and neither needs the other: a page is decided by a
         * keyset cursor this side already holds. Awaited one after the other they added up — measured
         * on the development instance in ADR 0139, a page of 1,000 is about 245 ms of server time,
         * and an account with ten thousand readable containers is ten of those *plus* ten rounds of
         * frames and acknowledgements. Overlapped, the copy costs the larger of the two rather than
         * their sum.
         *
         * One page ahead and no more. Two would be a second scan's worth of rows held in memory for
         * a client that may be about to stop acknowledging, which is the case the pacing exists for.
         */
        let pending: Promise<FirstCopy> | undefined = this.feed.firstCopy(userId, undefined, rowsPerRead);

        for (let round = 0; round < maxRounds && pending; round += 1) {
            const page: FirstCopy = await pending;
            // Read once, from the first page, and repeated on every frame: anything that changes
            // during the copy is then delivered again by the feed rather than falling in the gap.
            watermark ??= page.now;
            const last = page.nextCursor === null;
            /*
             * Started before a single frame goes out, and settled either way before this returns:
             * an early return below leaves a promise nobody awaits, and an unhandled rejection from
             * one takes the process down rather than the copy.
             */
            pending = last ? undefined : this.feed.firstCopy(userId, page.nextCursor ?? undefined, rowsPerRead);
            pending?.catch(() => undefined);

            for (const [index, batch] of chunk(page.rows, rowsPerFrame).entries()) {
                const lastOfPage = index === Math.ceil(page.rows.length / rowsPerFrame) - 1;
                connection.sendRaw(
                    this.frame({
                        rows: batch,
                        // On the first frame of the page rather than spread across its frames: the
                        // edges are a hint (ADR 0142) and a receiver keyed by source id does not care
                        // which frame carried them, so splitting them would be work for nothing.
                        ...(index === 0 && { references: page.references }),
                        watermark,
                        // The denominator, on every frame of the copy — a receiver that joined late,
                        // or dropped and resumed, still knows the size of the job it is watching.
                        ...(page.total !== undefined && { total: page.total }),
                        complete: last && lastOfPage
                    })
                );
                sent += batch.length;
                // After the frame, not before it: what is being bounded is what is in flight.
                if (!(await acknowledged(connection, quiet, this.log, "containers"))) {
                    return sent;
                }
            }
            // A page with nothing in it still has to be answered, or a reader with nothing readable
            // waits for a `complete` that never comes.
            if (page.rows.length === 0) {
                connection.sendRaw(
                    this.frame({
                        rows: [],
                        references: page.references,
                        watermark,
                        ...(page.total !== undefined && { total: page.total }),
                        complete: last
                    })
                );
            }
            /*
             * And what those containers hold (ADR 0140) — a page at a time, behind the rows.
             *
             * Behind, because the listing is only useful to a receiver that has the container to
             * attach it to; a page at a time rather than at the end, because the whole point is that
             * the copy can start asking for bytes while the rest of the workspace is still arriving.
             */
            await this.announceBlobs(connection, page.rows, quiet);
            if (last) {
                return sent;
            }
        }
        return sent;
    }

    /**
     * The top of every tree this reader holds — its roots and what is directly inside them — ahead of
     * the scan (ADR 0169).
     *
     * **The scan is in id order, and an id is a creation time.** A top-level folder made last month is
     * therefore at the end of the copy, behind every message in every room that is older than it, and
     * the sidebar's top level is not whole until the last frame lands. On an account of 22,000
     * containers that was the four seconds somebody watched their folders appear in.
     *
     * Ordering, never access, exactly as {@link pushWanted}: `roots` and `children` go through the same
     * ACL as every other read, and each row is sent again by the scan. `complete: false` and the
     * client's own watermark, because this is a prefix of the copy and not progress through it. And
     * best-effort: a failure here costs the head start and must not cost the copy.
     */
    private async pushTop(connection: Connection, userId: string): Promise<void> {
        try {
            const roots = (await this.containers.roots(userId)).slice(0, topRoots);
            const levels = await Promise.all(
                roots.map((root) =>
                    this.containers.children(userId, root.id, { limit: topChildren, includeDeleted: false })
                )
            );
            const rows = [...roots, ...levels.flatMap((level) => level.items)];
            // Paced like the scan (ADR 0137): at its bounds this is thousands of rows, and a prefix
            // that skipped the acknowledgement would be the one frame the bound does not cover.
            const quiet = { since: 0 };
            for (const batch of chunk(rows, rowsPerFrame)) {
                connection.sendRaw(this.frame({ rows: batch, watermark: 0, complete: false }));
                if (!(await acknowledged(connection, quiet, this.log, "containers"))) {
                    return;
                }
            }
        } catch (error) {
            this.log.debug({ err: error, userId }, "could not send the top of the tree ahead of the copy");
        }
    }

    /**
     * The handful of containers a client said it needs to draw, sent ahead of the copy (ADR 0141).
     *
     * **Ordering, not access.** Each id goes through `containers.get`, which is the same ACL every
     * other row goes through, so one naming a container this reader may not see is left out exactly
     * as the scan would have left it out. Nothing here is sent that the copy would not have sent.
     *
     * `complete: false`, always: this is a prefix of the copy and not the copy. A client that treated
     * it as the whole answer would conclude that everything else had been deleted.
     */
    private async pushWanted(
        connection: Connection,
        userId: string,
        want: readonly string[],
        since: number
    ): Promise<void> {
        if (want.length === 0) {
            return;
        }
        const rows: Container[] = [];
        for (const containerId of want) {
            try {
                rows.push(await this.containers.get(userId, containerId));
            } catch {
                // Not readable, or gone. The copy is the authority on both and will say so by not
                // carrying it; there is nothing to report here.
            }
        }
        if (rows.length > 0) {
            /*
             * **The client's own watermark back to it**, which is what `since` is.
             *
             * A receiver takes the watermark off every frame it applies, so any other number here
             * would move it: a higher one would skip whatever the scan is about to send, and a lower
             * one would undo progress a reconnecting client had already made. This frame is a
             * shortcut through the copy, not progress through it.
             */
            connection.sendRaw(this.frame({ rows, watermark: since, complete: false }));
        }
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
                if (!(await acknowledged(connection, quiet, this.log, "containers"))) {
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
            await this.announceBlobs(connection, rows, quiet);
            if (changes.complete) {
                return sent;
            }
        }
        return sent;
    }

    /**
     * The files a page of containers holds, for a connection that asked for them.
     *
     * Silent for everybody else, which is nearly everybody: a browser tab has a server and asks for a
     * blob when it draws one. The failure is swallowed on purpose — a listing that could not be built
     * costs this copy its files and not its rows, and the rows are the half a client cannot recover
     * without.
     */
    private async announceBlobs(connection: Connection, rows: Container[], quiet: Quiet): Promise<void> {
        if (rows.length === 0 || !this.blobs || !this.wantsBlobs.has(connection)) {
            return;
        }
        try {
            await this.blobs.announce(
                connection,
                rows.map((row) => row.id),
                quiet
            );
        } catch (error) {
            this.log.warn({ err: error, userId: connection.principal.userId }, "could not push a page of blob lists");
        }
    }

    private frame(parts: {
        rows: Container[];
        removed?: string[];
        documents?: { containerId: string; kind: "content" | "tree" }[];
        references?: ContainerReference[];
        watermark: number;
        complete: boolean;
    }): SyncContainers {
        return {
            channel: "sync",
            type: "containers",
            rows: parts.rows,
            removed: parts.removed ?? [],
            documents: parts.documents ?? [],
            references: parts.references ?? [],
            watermark: parts.watermark,
            complete: parts.complete
        };
    }
}

function chunk<T>(items: readonly T[], size: number): T[][] {
    const chunks: T[][] = [];
    for (let at = 0; at < items.length; at += size) {
        chunks.push(items.slice(at, at + size));
    }
    return chunks;
}
