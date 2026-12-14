import type { Container, FirstCopy, SyncContainers } from "@note/protocol";
import type { Connection, ConnectionRegistry } from "./gateway.js";
import type { ChangeFeed } from "../containers/changes.js";
import type { ContainerService, ContainerChangeEvent } from "../containers/service.js";
import type { Logger } from "../logger.js";
import { acknowledged, type Quiet } from "./pacing.js";
import type { BlobPush } from "./blobs.js";

/**
 * Containers, pushed (ADR 0103).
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
 * `since: 0` is "I hold nothing" and is answered from the ACL-scoped scan (ADR 0103); anything else
 * is a watermark and is answered from the change feed (ADR 0103). They are genuinely different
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
 * How much of the top of the tree goes out ahead of a first copy (ADR 0103): roots, and one page of
 * what is directly inside each. Bounds rather than targets — anything past them arrives with the copy,
 * which is where all of it used to be.
 */
const topRoots = 50;
const topChildren = 500;

/**
 * **A catch-up budget per account, shared by every socket that account has open** (L8, the
 * 2026-09-17 review).
 *
 * {@link ContainerPush.running} bounds one connection to one catch-up at a time, and the gateway
 * bounds an account to 32 sockets, but nothing bounded how *often*. A catch-up leaves the HTTP rate
 * limiter behind on purpose, and a client chooses its own `since`: 32 sockets each asking for
 * `since: 1` the moment the last answer finished was a full feed scan per socket per round, for as
 * long as the loop ran.
 *
 * A token bucket: {@link catchUpBurst} at once, refilled at {@link catchUpsPerMinute}. A person never
 * meets it — a reconnect asks once per window, a desktop app once per connection, and a network that
 * drops takes every one of those with it at the same moment, which is what the burst is sized for.
 *
 * **Past it, a catch-up is delayed rather than refused.** Every client already treats a catch-up as
 * something that arrives when it arrives, and a refusal would be a frame none of them knows how to
 * answer except by asking again. The delay is a reservation — the bucket goes into debt and each
 * waiter sleeps until its own token would have been there — and the debt is bounded by the one
 * catch-up per connection the running set allows, so at most 32 of them, about a minute of waiting
 * for a client that has earned it.
 *
 * Per process: an account whose sockets are spread over several API instances has one budget on each.
 * That is a constant factor on a bound whose purpose is to stop a loop, not to meter a person.
 *
 * Module state rather than a field, so that a second `ContainerPush` — the tests make many — cannot
 * become a second budget for the same account.
 */
const catchUpsPerMinute = 30;
/** How long {@link ContainerPush.position} answers from memory. */
const positionCacheMs = 5_000;

/**
 * How many times a connection's catch-up is looked at again after the settle window, while a writer
 * still in flight holds the feed below where it stood when the client asked. Ten windows is about ten
 * minutes by default, long past any transaction the server itself holds open.
 */
const tailFollowUps = 10;
const catchUpBurst = 20;
const catchUpBudgets = new Map<string, { tokens: number; at: number }>();
let budgetsSweptAt = 0;

/** Takes one catch-up from an account's budget, and says how long to wait before running it. */
function reserveCatchUp(userId: string, now: number): number {
    const perMs = catchUpsPerMinute / 60_000;
    // An entry that has refilled to the brim says nothing absence does not, so it is dropped. Swept at
    // most once a minute, which keeps the map to the accounts that asked recently.
    if (now - budgetsSweptAt >= 60_000) {
        budgetsSweptAt = now;
        for (const [key, entry] of catchUpBudgets) {
            if (entry.tokens + (now - entry.at) * perMs >= catchUpBurst) {
                catchUpBudgets.delete(key);
            }
        }
    }
    const entry = catchUpBudgets.get(userId) ?? { tokens: catchUpBurst, at: now };
    entry.tokens = Math.min(catchUpBurst, entry.tokens + (now - entry.at) * perMs) - 1;
    entry.at = now;
    catchUpBudgets.set(userId, entry);
    return entry.tokens >= 0 ? 0 : Math.ceil(-entry.tokens / perMs);
}

/** Pushes container rows to a socket: the catch-up a client asks for once, then every change. */
export class ContainerPush {
    /**
     * Connections that asked for the files as well as the rows (ADR 0103).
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
     * working (turning "Everything" on mid-connection asks again, ADR 0103) without letting a client
     * stack copies up.
     */
    private readonly running = new WeakSet<Connection>();
    private readonly waiting = new WeakMap<Connection, { since: number; blobs: boolean }>();

    constructor(
        private readonly registry: ConnectionRegistry,
        private readonly feed: ChangeFeed,
        private readonly containers: ContainerService,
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
    async catchUp(connection: Connection, since: number, blobs = false, followUp = false): Promise<void> {
        if (this.running.has(connection)) {
            this.waiting.set(connection, { since, blobs });
            return;
        }
        this.running.add(connection);
        try {
            await this.run(connection, since, blobs, followUp);
            for (;;) {
                const next = this.waiting.get(connection);
                if (!next) {
                    return;
                }
                this.waiting.delete(connection);
                await this.run(connection, next.since, next.blobs, false);
            }
        } finally {
            this.running.delete(connection);
            this.waiting.delete(connection);
        }
    }

    /** One catch-up, from the frame that asked for it. Bounded by {@link catchUp}, never called raw. */
    private async run(connection: Connection, since: number, blobs: boolean, followUp: boolean): Promise<void> {
        const userId = connection.principal.userId;
        const wait = reserveCatchUp(userId, Date.now());
        if (wait > 0) {
            // Still in the running set while it sleeps, so a frame sent meanwhile supersedes the one
            // waiting rather than taking a second reservation. See `catchUpBudgets`.
            this.log.info({ userId, waitMs: wait }, "an account asked to be caught up faster than its budget");
            await new Promise((resolve) => setTimeout(resolve, wait));
            if (connection.socket.readyState !== connection.socket.OPEN) {
                return;
            }
        }
        const started = Date.now();
        let sent: number;

        // Remembered before the copy rather than after it, so that a container changing *during* the
        // copy is announced with its files like every other change is.
        if (blobs && this.blobs) {
            this.wantsBlobs.add(connection);
        }

        try {
            // The account's private root is made on first use, and the copy is now that use: the shell
            // stopped asking `GET /api/containers/roots` (ADR 0135), which was the only other door a
            // person walks through. An account made by `seed:admin` or an invitation has no root until
            // then, and a tree with no root of its own stays a skeleton for ever. A new root's `rev`
            // is above any watermark, so the scan below — first copy or catch-up — carries it.
            await this.containers.ensureUserRoot(userId);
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
        if (since !== 0) {
            await this.followUpOnTheTail(connection, blobs, followUp);
        }
    }

    /** The last answer of {@link position}, and when it was read. */
    private settled: { position: number; at: number } | undefined;
    private settling: Promise<number> | undefined;

    /**
     * Where the feed stands, settled — the position a browser tab resumes from after its socket drops
     * (ADR 0135 §6). Everything past it is either pushed live to an open socket or still inside the
     * settle window, so a catch-up from here misses nothing; it may repeat what was pushed live, which
     * is an upsert.
     *
     * One answer for every socket, kept {@link positionCacheMs}: it is three ceilings over the whole
     * feed, and every quiet socket asks once a heartbeat. A stale answer is an older position, which
     * costs a few rows sent twice and never a row missed.
     */
    async position(now = Date.now()): Promise<number> {
        if (this.settled && now - this.settled.at < positionCacheMs) {
            return this.settled.position;
        }
        this.settling ??= this.feed
            .now()
            .then((position) => {
                this.settled = { position, at: now };
                return position;
            })
            .finally(() => {
                this.settling = undefined;
            });
        return this.settling;
    }

    /** Where each connection's last catch-up said it was level, for {@link followUpOnTheTail}. */
    private readonly reached = new WeakMap<Connection, number>();

    /** What a connection's follow-ups are still owed: the feed's newest number when it asked, and tries left. */
    private readonly tails = new WeakMap<Connection, { target: number; left: number }>();

    /**
     * **What the catch-up held back, sent once it has settled** (ADR 0135).
     *
     * The feed stops short of anything a writer still in flight may land below, and of the settle
     * window. So a catch-up says `complete` at a watermark behind the newest changes, and those arrive
     * with the **next** catch-up — which is the next connection. What changed while this socket was up
     * is pushed live and is not the problem; what changed *before* it connected was, and a desktop app
     * that stayed connected went on without it: a folder made a moment before the laptop woke was a
     * folder its copy never held. That was invisible while every read was asked of the server a
     * second time; the copy answers whole levels now, so it has to hold them.
     *
     * The target is the newest number drawn when the client asked: anything above it was drawn after
     * the socket subscribed, and is pushed live. One look after the window is usually enough, but a
     * writer held open longer than that holds the ceiling below the target, so the follow-up repeats,
     * at most {@link tailFollowUps} times, until the connection's watermark reaches it.
     */
    private async followUpOnTheTail(connection: Connection, blobs: boolean, again: boolean): Promise<void> {
        const reached = this.reached.get(connection);
        if (reached === undefined || this.feed.settleMs === 0) {
            return;
        }
        let tail = this.tails.get(connection);
        if (!again) {
            try {
                tail = { target: await this.feed.latest(), left: tailFollowUps };
            } catch {
                return;
            }
            this.tails.set(connection, tail);
        }
        if (!tail || reached >= tail.target || tail.left === 0) {
            this.tails.delete(connection);
            return;
        }
        tail.left -= 1;
        const timer = setTimeout(() => {
            if (connection.socket.readyState === connection.socket.OPEN) {
                void this.catchUp(connection, reached, blobs, true);
            }
        }, this.feed.settleMs + 1000);
        timer.unref?.();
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
        const byUser = this.connectionsByUser();
        if (byUser.size === 0) {
            return;
        }

        /*
         * The two changes that can take a container out of what somebody reads without destroying it
         * (M7, the 2026-09-17 review; ADR 0103). A delete has its tombstone in `removed`; a withdrawn
         * share or a move out of a shared folder has nothing, because every row is still there.
         */
        const narrows = event.change === "moved" || event.change === "aclChanged";

        for (const [userId, sockets] of byUser) {
            let row: Container | undefined;
            try {
                row = await this.containers.get(userId, event.containerId);
            } catch {
                /*
                 * Not readable by this account, or gone. For an ordinary change there is nothing to
                 * say: a reader that holds a deleted row finds out from the removals.
                 *
                 * For a move or a grant change this may be the moment the reader *lost* it, and no
                 * later frame would ever say so — so it is told the id, and its copy forgets the
                 * container and asks again, through the ACL, for what it holds beneath it (ADR 0103).
                 *
                 * **Sent to every connected reader who cannot read it, including those who never
                 * held it.** Who held it before the change is not knowable here — the grant or the
                 * parent it was reached through is already gone — and asking is exactly the check
                 * that just failed. That is the reasoning `removed` already rests on, unfiltered by
                 * design (ADR 0103): an id with no row says nothing about what the container is, and
                 * a receiver acts only on the ids it holds.
                 */
                if (event.change === "deleted" && event.parentId) {
                    await this.tellRemoved(userId, sockets, event.containerId, event.parentId);
                    continue;
                }
                if (narrows) {
                    const frame = this.frame({
                        rows: [],
                        unreadable: [event.containerId],
                        watermark: 0,
                        complete: true,
                        live: true
                    });
                    for (const socket of sockets) {
                        socket.sendRaw(frame);
                    }
                }
                continue;
            }
            /*
             * `live` (L5): this is somebody's change, not a page of this reader's catch-up, so its
             * watermark and `complete` are not a position. They stay `0` and `true` because an app
             * built before `live` existed parses them, and changing what it reads is not this
             * frame's business.
             */
            const frame = this.frame({ rows: [row], watermark: 0, complete: true, live: true });
            for (const socket of sockets) {
                socket.sendRaw(frame);
                /*
                 * A container whose files changed is a container that changed — `BlobService` bumps
                 * the row for exactly this reason (ADR 0103) — so the listing rides the same event.
                 *
                 * Not awaited. This loop is the fan-out to *everybody* who may see the container, and
                 * a listing that had to be acknowledged before the next person was told would make
                 * one slow socket everybody else's problem. The listing is one frame either way.
                 */
                void this.announceBlobs(socket, [row], { since: 0 });
            }
        }
    }

    /**
     * A container **destroyed** — no row left to send — told as a removal to a reader of its parent
     * (2026-12-14). Such a reader may have held it, and nothing live used to say it was gone: only
     * a catch-up carries `removed`, so a deleted link or a heading typed away stayed in every open
     * tree until a reconnect. `removed` is unfiltered by design (ADR 0103) — an id says nothing about
     * what a container was, and a receiver acts only on the ids it holds — so the parent check is
     * about not handing ids to strangers rather than about correctness.
     */
    private async tellRemoved(
        userId: string,
        sockets: readonly Connection[],
        containerId: string,
        parentId: string
    ): Promise<void> {
        try {
            await this.containers.get(userId, parentId);
        } catch {
            return;
        }
        const frame = this.frame({ rows: [], removed: [containerId], watermark: 0, complete: true, live: true });
        for (const socket of sockets) {
            socket.sendRaw(frame);
        }
    }

    /**
     * A document went quiet after a change: tell everyone who may read it (ADR 0135).
     *
     * The live half of the feed's `documents`, which until now only a catch-up carried. A socket
     * subscribed to the document already has the update itself; what nobody had was the fact, so a
     * view drawing the **text** of something it was not subscribed to — a transcript's message bodies,
     * a mailbox's previews, a wiki page beside its category — had no event to re-read on, and asked
     * the server a second time behind every answer instead, or polled.
     *
     * Called on the document's **settle** (400 ms after its last update, once per burst, and only on
     * the instance that accepted the update), so typing costs one frame per pause rather than one per
     * keystroke. The row rides along, with this reader's permission, because it is already in hand
     * from the permission check and it is what tells a receiver where the container is.
     */
    async announceDocument(containerId: string, kind: "content" | "tree"): Promise<void> {
        const byUser = this.connectionsByUser();
        for (const [userId, sockets] of byUser) {
            let row: Container;
            try {
                row = await this.containers.get(userId, containerId);
            } catch {
                // Not readable by this account, or gone: it is told nothing, not even the id.
                continue;
            }
            const frame = this.frame({
                rows: [row],
                documents: [{ containerId, kind }],
                watermark: 0,
                complete: true,
                live: true
            });
            for (const socket of sockets) {
                socket.sendRaw(frame);
            }
        }
    }

    // --- internals --------------------------------------------------------------------------------

    private connectionsByUser(): Map<string, Connection[]> {
        const byUser = new Map<string, Connection[]>();
        for (const connection of this.registry.all()) {
            const list = byUser.get(connection.principal.userId);
            if (list) {
                list.push(connection);
            } else {
                byUser.set(connection.principal.userId, [connection]);
            }
        }
        return byUser;
    }

    /** Everything this reader can read, from the ACL-scoped scan (ADR 0103). */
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
         * on the development instance in ADR 0103, a page of 1,000 is about 245 ms of server time,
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
            pending?.catch(() => undefined); // only marks it handled: the next round's `await pending` sees the error

            for (const [index, batch] of chunk(page.rows, rowsPerFrame).entries()) {
                const lastOfPage = index === Math.ceil(page.rows.length / rowsPerFrame) - 1;
                connection.sendRaw(
                    this.frame({
                        rows: batch,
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
                        watermark,
                        ...(page.total !== undefined && { total: page.total }),
                        complete: last
                    })
                );
            }
            /*
             * And what those containers hold (ADR 0103) — a page at a time, behind the rows.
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
     * the scan (ADR 0103).
     *
     * **The scan is in id order, and an id is a creation time.** A top-level folder made last month is
     * therefore at the end of the copy, behind every message in every room that is older than it, and
     * the sidebar's top level is not whole until the last frame lands. On an account of 22,000
     * containers that was the four seconds somebody watched their folders appear in.
     *
     * Ordering, never access: `roots` and `children` go through the same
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
            // Paced like the scan (ADR 0103): at its bounds this is thousands of rows, and a prefix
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

    /** What has changed since a watermark, from the feed (ADR 0103). */
    private async pushChanges(connection: Connection, userId: string, since: number): Promise<number> {
        let watermark = since;
        let sent = 0;
        const quiet = { since: 0 };

        for (let round = 0; round < maxRounds; round += 1) {
            const changes = await this.feed.since(userId, watermark, rowsPerRead);
            watermark = changes.watermark;
            // The change's own `rev` on the row it carries, which is what lets a reader refuse this
            // page's copy of a row a live frame has already brought it a newer one of: the page was
            // read before that change and may arrive after it (`containerSchema.rev`).
            const rows = changes.rows.map((change) => ({
                ...change.container,
                rev: change.container.rev ?? change.rev
            }));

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
                this.reached.set(connection, watermark);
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
        unreadable?: string[];
        watermark: number;
        complete: boolean;
        live?: true;
    }): SyncContainers {
        return {
            channel: "sync",
            type: "containers",
            rows: parts.rows,
            removed: parts.removed ?? [],
            // Absent rather than empty, as the schema asks, so a frame that has none is byte for byte
            // what an installed app has always been sent.
            ...(parts.unreadable && parts.unreadable.length > 0 && { unreadable: parts.unreadable }),
            documents: parts.documents ?? [],
            // Always empty since ADR 0135; the field stays because installed apps' schema requires it.
            references: [],
            watermark: parts.watermark,
            complete: parts.complete,
            ...(parts.live && { live: true as const })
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
