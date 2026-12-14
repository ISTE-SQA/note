import { blobSchema, containerTextSchema, match, type Container } from "@note/protocol";
import type { LocalDatabase } from "./database.js";
import type { LocalStore } from "./store.js";
import { heldText, type LocalDocuments } from "../sync/documents.js";
import type { Logger } from "../logger.js";
import { batchWithPendingEdits, withPendingEdits, type PendingEdit } from "./pending-edits.js";
import { harvest, type Harvested } from "./projection/harvest.js";
import {
    followSearchRows,
    inBatches,
    rowsPerStatement,
    writeAttachments,
    writeBlobRows,
    writeBodies,
    writeContainers,
    writeRow,
    writeRows,
    writeTexts
} from "./projection/writes.js";

/**
 * Turning what the server said into rows (ADR 0041).
 *
 * The copy is a cache of **responses** — every `GET /api/…` that succeeded, sealed, keyed by its path
 * (ADR 0041). That is the whole offline read path and it stays exactly as it was: this does not
 * replace it, it reads alongside it.
 *
 * What it reads out is every container-shaped object anywhere in a stored answer. Most of them come
 * from *listings* rather than from anybody fetching a container on its own, which is the reason a
 * harvest finds so much more than the number of pages somebody visited would suggest — and it is why
 * this is a recursive walk over the JSON rather than a set of known response shapes. The shape of an
 * answer is the platform's business and this must not have to track it.
 *
 * ### Two ways in, and both are needed
 *
 * **The sweep** ({@link rebuild}) walks the whole cache. It runs when the database came up empty —
 * a first launch, a discarded checkpoint, a cleared account — and is the only thing that can pick up
 * responses stored before this existed.
 *
 * **The trickle** ({@link absorb}) takes each response as the proxy stores it, so the index is
 * current rather than as current as the last sweep. Queued and flushed on a timer: PGlite is
 * single-connection, and a write per response would put the database on the critical path of every
 * request the shell makes.
 *
 * ### Where a body comes from
 *
 * The title is in the listing; the text is not. A container's text lives in its CRDT, and this peer
 * holds the documents it is a peer *of* (ADR 0042) — so a container whose document has never been
 * opened on this machine is findable by its title and no further. That is the stated limit of an
 * offline index and the honest half of ADR 0041.
 */

/** How long a burst of responses is allowed to accumulate before it reaches the database. */
const flushAfterMs = 750;

/** How long {@link Projection.rebuild} reads stored answers before letting anything else run. */
const sweepSliceMs = 20;

/**
 * Turns what the server answered into the copy's rows and search index, batched off the request
 * path.
 */
export class Projection {
    private readonly queued = new Map<string, Harvested>();
    /** Containers whose text has changed under us and whose row needs its body read again. */
    private readonly bodies = new Set<string>();
    /** The platform's text projection, per container, as `/api/containers/:id/text` answered it. */
    private readonly texts = new Map<string, { text: string; source: string; truncated: boolean }>();
    /** Which blobs a container references, in the order the listing gave them. */
    private readonly attachments = new Map<string, { id: string; body: string }[]>();
    /** Parents whose children this machine has now seen to the end. See `database.ts` on `listed`. */
    private readonly levels = new Set<string>();
    /**
     * A blob's own row as `GET` or `PATCH /api/blobs/:id` last answered it, by blob id (ADR 0103).
     *
     * `container_blob.body` is each listing's copy of the same object, and it is what answers
     * `GET /api/blobs/:id` offline — ahead of the response cache. A listing is only re-sent when a
     * container's row moves, so marking a file safe updated nothing here: the model went on answering
     * with the flag from the last listing and beat the newer answer the cache was holding. The flag is
     * about the bytes, so every listing that names them takes the newer body.
     */
    private readonly blobRows = new Map<string, string>();
    private timer: ReturnType<typeof setTimeout> | undefined;
    /**
     * What this machine has changed and not yet delivered, laid over every row the server describes
     * until it is (`store/pending-edits.ts`). Set once the outbox exists; nothing is laid over before.
     */
    private pendingEdits: () => ReadonlyMap<string, readonly PendingEdit[]> = () => new Map();
    /** Set while {@link rebuild} reads the cache, so what it absorbs is written once, at the end. */
    private sweeping = false;
    private flushing: Promise<void> | undefined;

    constructor(
        private readonly db: LocalDatabase,
        private readonly store: LocalStore,
        private readonly documents: LocalDocuments,
        private readonly log: Logger
    ) {}

    /** Where the undelivered writes come from — the outbox. See {@link pendingEdits}. */
    layOver(source: () => ReadonlyMap<string, readonly PendingEdit[]>): void {
        this.pendingEdits = source;
    }

    /**
     * Takes one stored response, if it is one that can hold containers.
     *
     * Cheap enough to call on the proxy's path: a JSON parse and a walk, then a map insert. Nothing
     * here touches the database — see {@link flush}.
     */
    absorb(contentType: string, body: Buffer, path?: string): void {
        if (!contentType.includes("json")) {
            return;
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(body.toString("utf8"));
        } catch {
            return;
        }
        if (path !== undefined) {
            this.take(path, parsed);
        }
        for (const container of harvest(parsed)) {
            // Within one burst as well as across launches: a listing and an embed card in the same
            // response describe the same container to different depths, and the deeper one wins
            // however they are ordered. See `database.ts` on `complete`.
            const existing = this.queued.get(container.id);
            if (existing?.container && !container.container) {
                continue;
            }
            this.queued.set(container.id, container);
        }
        this.later();
    }

    /**
     * The two answers that are *about* a container without being one.
     *
     * Everything else in this file works by shape — anything with an id, a type and a title is a
     * container, wherever it was nested — which is what keeps the harvest from being a second copy of
     * the platform's DTOs. These two cannot be: `{text, source, truncated}` and a bare array of blobs
     * say nothing about which container they belong to. The **URL** is the only thing that does, so
     * these two are keyed by route rather than recognised by shape.
     *
     * Neither is derivable here. A text projection is composed by the plugin that owns the type,
     * server-side, under a character budget (ADR 0036) — this machine holds the CRDT the document
     * kind of it comes from and has no way at all to produce a mail's or a calendar's. And which
     * blobs a container references is a join nothing local can stand in for.
     */
    private take(path: string, parsed: unknown): void {
        const split = path.indexOf("?");
        const pathname = split === -1 ? path : path.slice(0, split);
        // `/api/containers/:id/text` and `/api/containers/:id/blobs`: `match` answers with the
        // route's name and not its parameters, and both patterns put the id in the fourth segment.
        const containerId = pathname.split("/")[3];
        if (containerId === undefined) {
            return;
        }
        const route = match("GET", pathname);
        if (route === "blob") {
            // `/api/blobs/:id` — the same pattern for the `PATCH` that changes the flag, whose answer
            // the proxy hands here too. The id is the blob's, in the same segment.
            const blob = blobSchema.safeParse(parsed);
            if (blob.success && blob.data.id === containerId) {
                this.blobRows.set(blob.data.id, JSON.stringify(parsed));
            }
            return;
        }
        if (route === "containerText") {
            const text = containerTextSchema.safeParse(parsed);
            if (text.success) {
                this.texts.set(containerId, text.data);
            }
            return;
        }
        if (route === "containerChildren") {
            /*
             * The end of a level, and nothing else is one.
             *
             * `nextCursor: null` says this page is the last, and to be holding this page the walk
             * must have stored every page before it — cursors come from the page ahead, so there is
             * no way to be here having skipped one. A **filtered** listing is excluded: a page of
             * everything matching "budget" ends too, and says nothing about the level.
             */
            const page = parsed as { nextCursor?: unknown } | null;
            const filtered = new URLSearchParams(split === -1 ? "" : path.slice(split + 1)).has("query");
            if (!filtered && page !== null && typeof page === "object" && page.nextCursor === null) {
                this.levels.add(containerId);
            }
            return;
        }
        if (route === "containerBlobs" && Array.isArray(parsed)) {
            const rows: { id: string; body: string }[] = [];
            /*
             * **A blob id once per container, whatever the listing says.**
             *
             * `container_blob` is keyed `(container_id, blob_id)` and a drain writes a batch of it as
             * one `insert … on conflict`, which Postgres refuses outright — `21000`, "cannot affect
             * row a second time" — if that key appears twice in the statement. The server has served
             * such a listing: `blob_reference` is unique per *role*, so a container holding the same
             * bytes as `content` and as `outbound` was two rows of an answer that names no roles.
             *
             * The blast radius is why this is deduplicated here rather than left to the server alone.
             * The drain deletes every listed container's rows before it inserts any of them, so one
             * repeated id emptied `container_blob` for **the whole batch** and threw before the search
             * bodies below — a copy that reported itself complete, with no files in it and a single
             * warning to say so. A listing is somebody else's answer; the key is ours.
             */
            const seen = new Set<string>();
            for (const row of parsed) {
                const blob = blobSchema.safeParse(row);
                if (blob.success && !seen.has(blob.data.id)) {
                    seen.add(blob.data.id);
                    rows.push({ id: blob.data.id, body: JSON.stringify(row) });
                }
            }
            // An empty listing is an answer — most containers reference nothing — and has to replace
            // whatever was there, or a blob that was detached stays attached in the copy for ever.
            this.attachments.set(containerId, rows);
        }
    }

    /** The text of a container this peer holds has moved on; its indexed body is now stale. */
    touched(containerId: string): void {
        this.bodies.add(containerId);
        this.later();
    }

    /**
     * The whole cache, walked.
     *
     * One pass, one statement per container. Slower than a single multi-row insert and much easier to
     * be sure of; it runs at most once per launch and only when the checkpoint did not come back.
     *
     * **The sweep gives the loop a turn every {@link sweepSliceMs}.** Reading every stored answer is
     * an unseal, a decompress and a JSON parse each, all synchronous, and it ran as one block before
     * the first statement: measured at 24,000 containers on this machine, a **1.09 s** stall of the
     * main process — every window's requests and the sync socket waiting behind it — on a launch that
     * already had to rebuild. The writes after it yield per statement already (ADR 0041). Sliced, the
     * longest stall of the whole rebuild is ~50–70 ms and it is no slower, because the reads no longer
     * mark every row used (see `LocalStore.get`), which was a write per row and a commit per slice.
     */
    async rebuild(): Promise<void> {
        const started = Date.now();
        // Nothing is written until the sweep is done: a turn handed to the loop would otherwise hand
        // the flush timer a half-read cache, and several small drains measured up to 0.5 s slower.
        this.sweeping = true;
        try {
            let slice = Date.now();
            for (const path of this.store.paths()) {
                const held = this.store.get(path, { touch: false });
                if (held) {
                    this.absorb(held.contentType, held.body, path);
                }
                if (Date.now() - slice >= sweepSliceMs) {
                    await new Promise<void>((resolve) => setImmediate(resolve));
                    slice = Date.now();
                }
            }
        } finally {
            this.sweeping = false;
        }
        // Every container the sweep found needs its body looked up as well: on a first launch the
        // documents this peer holds are the only text there is.
        for (const id of this.queued.keys()) {
            this.bodies.add(id);
        }
        const found = this.queued.size;
        await this.flush();
        this.log.info({ containers: found, ms: Date.now() - started }, "harvested the local copy into the database");
    }

    /**
     * Containers this machine is **asserting**, rather than ones it read out of an answer.
     *
     * Two callers, and a third coming. `OfflineContainers` uses it for the four structural edits made
     * with no server (ADR 0042) — a container created offline has to appear in its parent's listing
     * at once, or the gesture looks like it failed. The change feed uses it for rows the server has
     * pushed. Neither goes through {@link absorb}, because neither is a response.
     *
     * Written straight through rather than queued: the caller is about to answer a request with this
     * row, and a listing read half a second later that does not have it in is the bug this exists to
     * close.
     */
    async apply(described: readonly Container[], options: { asserted?: boolean } = {}): Promise<void> {
        /*
         * **The server's rows as this machine has them; this machine's own as they are.**
         *
         * A pushed row describes a container as the server has it, which may be from before a change
         * made here that the courier has not delivered — so what is still queued is laid over it
         * (`store/pending-edits.ts`). A row this machine is asserting (`OfflineContainers`) already
         * holds every change made here, the newest included, and laying the queue over it would lay
         * an *older* queued write over a newer one: a folder made and named offline, then renamed,
         * came back under its first name.
         */
        /*
         * And a row this machine asserts goes in **without its `rev`**: it was built from whatever
         * answer was to hand, which may be older than the row held, and the edit it carries is newer
         * than both. Without one it is never refused as older (`projection/writes.ts`), and the
         * held `rev` stays for the server's own rows to be compared against.
         */
        const containers = options.asserted
            ? described.map(({ rev: _rev, ...row }) => row)
            : batchWithPendingEdits(described, this.pendingEdits());
        /*
         * **In batches, and one at a time only when a batch would not go in.**
         *
         * The push delivers a thousand rows in a frame and this used to be a thousand round trips to
         * PGlite, serialised against the same single connection the shell reads through — so a first
         * copy of a large instance was also the app at its least responsive. De-duplicated by id
         * first, because `on conflict do update` refuses a statement that names the same row twice
         * and a batch is only correct if every row in it is distinct.
         */
        const distinct = new Map(containers.map((container) => [container.id, container]));
        // Written again after a forget that has not reached the database: the newer answer wins.
        for (const id of distinct.keys()) {
            this.forgetting.delete(id);
        }
        const rows = [...distinct.values()];
        for (let at = 0; at < rows.length; at += rowsPerStatement) {
            const batch = rows.slice(at, at + rowsPerStatement);
            try {
                await writeRows(this.db, batch);
            } catch (error) {
                // The batch is the optimisation; the row is the behaviour. Anything a batch would not
                // take is retried one at a time below, where a single bad row costs only itself and
                // the level it belongs to.
                this.log.debug({ err: error, containers: batch.length }, "a batch of rows went in one at a time");
                await this.applyOneByOne(batch);
            }
            try {
                // Their search rows too, or a pushed rename shows offline but does not match until
                // the next harvest (`followSearchRows`). Search is never worth failing the write over.
                await followSearchRows(
                    this.db,
                    batch.map((row) => row.id)
                );
            } catch (error) {
                this.log.debug({ err: error }, "could not bring pushed rows' search entries level");
            }
        }
    }

    /** {@link apply}, for rows a batch would not take. Its error handling is the reason it exists. */
    private async applyOneByOne(containers: readonly Container[]): Promise<void> {
        for (const container of containers) {
            try {
                await writeRow(this.db, container);
            } catch (error) {
                /*
                 * **A projection that cannot be written must not take the request down** — the rule
                 * `drain` already follows, and the reason it does. This one needs a second half.
                 *
                 * The caller is about to answer a create, a rename or a move, and its other write —
                 * into the response cache — has already happened. If the model kept answering
                 * listings for the parent it had just failed to correct, it would answer them
                 * *without* the change, which is precisely the "the create looked like it failed"
                 * bug this path exists to prevent, one layer further down. So the level stops being
                 * one the model will speak for, and the cache answers it instead.
                 */
                this.log.warn({ err: error, containerId: container.id }, "could not write a container row");
                if (container.parentId !== null) {
                    await this.unlist(container.parentId);
                }
            }
        }
    }

    /** This level is no longer one the model may answer for. See {@link apply}. */
    private async unlist(containerId: string): Promise<void> {
        try {
            await this.db.write("update container set listed = false where id = $1", [containerId]);
        } catch (error) {
            this.log.warn({ err: error, containerId }, "could not withdraw a level from the model");
        }
    }

    /**
     * A whole first copy's worth of levels, all known in full because the set is closed.
     *
     * Only {@link Backfill.copyEverything} may say this, and only once its paging has completed: a
     * copy that holds every container this account can read holds every child of every one of them.
     * A partial copy claiming it is the lie `database.ts` describes under `listed`.
     */
    async markManyListed(containerIds: readonly string[]): Promise<void> {
        /*
         * One statement per batch, not one per container. This is called with **every id in the copy**
         * once a first copy completes (`Backfill.copyEverything`), so at a hundred thousand containers
         * a round trip each is a minute of database time after the copy has otherwise finished — the
         * app looking busy with nothing left to fetch.
         */
        for (const batch of inBatches(containerIds)) {
            // Two statements rather than an upsert: `on conflict do update` locks every row it meets
            // even when its condition then declines to change it, and a tuple lock is a page write.
            // Measured at 20,000 levels that were already listed: 44 MB written as an unconditional
            // upsert, 19 MB as a conditional one, and next to nothing as these two.
            await this.db.write(`update container set listed = true where id = any($1::uuid[]) and not listed`, [
                batch
            ]);
            await this.db.write(
                `insert into container (id, type, listed)
                 select id, '', true from unnest($1::uuid[]) as fresh(id)
                 where not exists (select 1 from container c where c.id = fresh.id)
                 on conflict (id) do update set listed = true`,
                [batch]
            );
        }
    }

    /**
     * Every level this copy holds is known in full.
     *
     * The claim {@link markManyListed} makes about a list of ids, made about the copy — which is what
     * the push's `complete` says (ADR 0103): the rows delivered since the watermark are every
     * container this account can read, so every level in the copy is complete, including the ones
     * whose rows arrived in an earlier frame.
     *
     * **That frame is the whole of it.** `complete` is set on the last frame of the last page and on
     * no other, so marking *that frame's rows* — which is what this did — left a copy of a hundred
     * thousand containers with a few hundred levels the model would answer for and every other one
     * refusing. Nothing in the app could see it while the shell read listings over HTTP; since
     * ADR 0135 the shell answers them from its own rows, so what was left asking was a plugin's
     * `children` call, offline, getting a 503 for a folder the copy holds in full.
     *
     * `where not listed` because this runs again on every later "level with the server": after the
     * first one it touches nothing.
     */
    async markEveryLevelListed(): Promise<void> {
        await this.db.write("update container set listed = true where not listed");
    }

    /**
     * This container's children are now known in full — because there are none.
     *
     * For something just made. Without it the pane that opens on a new container asks for a listing
     * the model declines to answer, and the emptiest possible container reports a failure to be
     * empty. See `database.ts` on `listed`.
     */
    async markListed(containerId: string): Promise<void> {
        await this.db.write(
            `insert into container (id, type, listed) values ($1, '', true)
             on conflict (id) do update set listed = true
             where not container.listed`,
            [containerId]
        );
    }

    /** Writes what has accumulated. Safe to call at any time; does nothing when there is nothing. */
    async flush(): Promise<void> {
        clearTimeout(this.timer);
        this.timer = undefined;
        // Serialised, because two flushes at once on a single connection is one of them waiting while
        // holding a batch that the other has already taken. After the previous one *settles*: a drain
        // that failed has told its own caller, and chained with `then` alone it would have failed every
        // flush after it without draining, so the projection stopped until the app restarted.
        const previous = this.flushing ?? Promise.resolve();
        const run = previous.catch(() => undefined).then(() => this.drain());
        this.flushing = run;
        await run;
    }

    /**
     * One container and everything under it, as this copy understands the tree.
     *
     * For the one thing the change feed cannot say: a share that was withdrawn (ADR 0103). The server
     * reports a *removal* when a row is destroyed, but a subtree that merely stopped being readable is
     * still there — so the copy is told the root of it and has to work out the rest from what it holds.
     *
     * **This replaced `known()`**, which returned every id in the copy so that a full pass could diff
     * it against everything the server listed. That diff was the reason a pass had to enumerate the
     * instance at all; with removals on the feed, the only question left is a bounded one about one
     * subtree.
     */
    async descendants(containerId: string): Promise<string[]> {
        const rows = await this.db.query<{ id: string }>(
            `with recursive subtree(id) as (
                 select id from container where id = $1
                 union
                 select c.id from container c join subtree on c.parent_id = subtree.id
             )
             select id from subtree`,
            [containerId]
        );
        return rows.map((row) => row.id);
    }

    /**
     * Forgets one container: the row and its searchable body.
     *
     * **This existed, was correct, and was called by nothing** until ADR 0103 — which is why the copy
     * only ever grew. Rows arrive by being harvested out of any stored answer, mostly listings, and a
     * container that has been deleted simply stops appearing in one; nothing ever revisited the row it
     * had already left behind. Offline search went on offering things that were gone.
     */
    async forget(containerId: string): Promise<void> {
        this.queued.delete(containerId);
        this.bodies.delete(containerId);
        this.texts.delete(containerId);
        this.attachments.delete(containerId);
        this.levels.delete(containerId);
        this.forgetting.add(containerId);
        this.forgotten ??= this.forgetGathered();
        await this.forgotten;
    }

    /**
     * Containers asked to be forgotten and not yet deleted. See {@link forgetGathered}.
     *
     * A row {@link apply} writes again is taken back out, so a container that is deleted and restored
     * in the same burst ends up present, exactly as it did when every forget was written at once.
     */
    private readonly forgetting = new Set<string>();
    private forgotten: Promise<void> | undefined;

    /**
     * Every forget of one burst, as five statements per two hundred containers rather than five per
     * container — **and off the turn that asked**.
     *
     * The main process is every window's thread, and PGlite runs each statement synchronously inside
     * it. A change feed reporting thousands of removals at once (a re-imported chat room, ADR 0069)
     * was five queued statements per container, chained through microtasks that never let the event
     * loop in between: measured, 8,000 forgets froze the process for 2.6 s. Gathered for one
     * `setImmediate`, and yielding between batches, the same burst is a handful of short statements.
     */
    private async forgetGathered(): Promise<void> {
        await new Promise<void>((resolve) => setImmediate(resolve));
        try {
            while (this.forgetting.size > 0) {
                const ids = [...this.forgetting].slice(0, rowsPerStatement);
                for (const id of ids) {
                    this.forgetting.delete(id);
                }
                try {
                    await this.deleteRows(ids);
                } catch (error) {
                    // One id the batch would not take — the column is `uuid` — must not keep the rest.
                    this.log.debug({ err: error, containers: ids.length }, "a batch of forgets went one at a time");
                    for (const id of ids) {
                        await this.deleteRows([id]).catch((rowError: unknown) => {
                            // Rows left behind keep a forgotten container searchable here, so it is said.
                            this.log.warn({ err: rowError, containerId: id }, "could not forget a container's rows");
                        });
                    }
                }
                await new Promise<void>((resolve) => setImmediate(resolve));
            }
        } finally {
            this.forgotten = undefined;
        }
    }

    private async deleteRows(ids: readonly string[]): Promise<void> {
        await this.db.write("delete from container where id = any($1::uuid[])", [ids]);
        await this.db.write("delete from container_text where container_id = any($1::uuid[])", [ids]);
        await this.db.write("delete from container_blob where container_id = any($1::uuid[])", [ids]);
        await this.db.write("delete from container_blob_listed where container_id = any($1::uuid[])", [ids]);
        await this.db.write("delete from search_document where container_id = any($1::uuid[])", [ids]);
    }

    // --- internals --------------------------------------------------------------------------------

    private later(): void {
        if (this.sweeping) {
            return;
        }
        this.timer ??= setTimeout(
            () =>
                void this.flush().catch((error: unknown) =>
                    this.log.warn({ err: error }, "could not flush the projection")
                ),
            flushAfterMs
        );
        this.timer.unref?.();
    }

    private async drain(): Promise<void> {
        // Answers the server gave, so what is still queued here is laid over them — see {@link apply}.
        const edits = this.pendingEdits();
        const containers = [...this.queued.values()].flatMap((entry) => {
            if (!entry.container || !edits.has(entry.id)) {
                return [entry];
            }
            const held = withPendingEdits(entry.container, edits);
            return held ? [{ ...entry, title: held.title, icon: held.icon, container: held }] : [];
        });
        this.queued.clear();
        const stale = [...this.bodies];
        this.bodies.clear();
        const texts = [...this.texts];
        this.texts.clear();
        const attachments = [...this.attachments];
        this.attachments.clear();
        const levels = [...this.levels];
        this.levels.clear();
        const blobRows = [...this.blobRows];
        this.blobRows.clear();
        if (
            containers.length === 0 &&
            stale.length === 0 &&
            texts.length === 0 &&
            attachments.length === 0 &&
            levels.length === 0 &&
            blobRows.length === 0
        ) {
            return;
        }

        await writeContainers(this.db, this.log, containers);

        try {
            // `insert … on conflict` rather than an update: a level can be listed before anything has
            // described the parent itself, and the mark has to survive that order.
            await this.markManyListed([...levels]);

            await writeTexts(this.db, texts);

            if (attachments.length > 0) {
                await writeAttachments(this.db, this.log, attachments);
            }

            // After the listings, so a blob's own newer answer wins over a listing in the same burst.
            // See {@link blobRows}.
            await writeBlobRows(this.db, blobRows);

            await writeBodies(this.db, stale, (id) => this.body(id));
        } catch (error) {
            // A projection that cannot be written is a search that finds less, not an app that stops.
            this.log.warn({ err: error }, "could not write part of the projection");
        }
    }

    /** The text this peer holds for a container, or `undefined` when it holds none. */
    private body(containerId: string): string | undefined {
        return heldText(this.documents, containerId, this.log, "could not read a document for the index");
    }
}
