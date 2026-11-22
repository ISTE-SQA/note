import { blobSchema, containerSchema, containerTextSchema, match, type Container } from "@note/protocol";
import { refreshPathsSql } from "@note/search-sql";
import type { LocalDatabase } from "./database.js";
import type { LocalStore } from "./store.js";
import type { LocalDocuments } from "../sync/documents.js";
import type { Logger } from "../logger.js";
import { batchWithPendingEdits, withPendingEdits, type PendingEdit } from "./pending-edits.js";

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

/**
 * A container as a stored answer describes it, and **how completely**.
 *
 * The first six fields are what any mention of a container carries — a search hit, an embed card, a
 * plugin's own payload — and they are enough to find it. `container` is the whole DTO, present only
 * when the answer was one the platform composed as a container: a listing's items, a batch read, a
 * single `GET`. See `database.ts` on `complete` for why the two may not be merged.
 */
interface Harvested {
    id: string;
    parentId: string | null;
    type: string;
    title: string;
    icon: string | null;
    deletedAt: string | null;
    updatedAt: string;
    /**
     * The dates a reader is shown and a date filter compares against: the source's where this stands
     * for something in another system, ours otherwise (ADR 0184).
     *
     * Resolved in {@link harvest} rather than here, because what an answer carries differs by shape —
     * a container has all four dates, a search hit has the two the server already resolved — and the
     * index wants one answer either way.
     */
    shownCreatedAt: string;
    shownUpdatedAt: string;
    container: Container | undefined;
}

/** How long a burst of responses is allowed to accumulate before it reaches the database. */
const flushAfterMs = 750;

/**
 * How many rows go into one statement.
 *
 * PGlite is a real Postgres over a message channel, and the cost of a write is dominated by the
 * round trip rather than by the row: measured, 2,000 upserts one at a time is 327ms and the same
 * 2,000 as one statement is 13ms. A first copy projects five rows per container — the container, its
 * search row, its text, its attachments, its level — so this is not a marginal saving. Measured on
 * the whole thing, the development instance's 10,111 readable containers copied end to end with the
 * index built as it goes: **493 containers a second at one row per statement, 708 at two hundred**.
 * Every one of those writes is also serialised against the single connection the shell reads
 * through, so it is the app's own responsiveness while a copy runs as much as it is the copy's.
 *
 * Two hundred rather than everything at once because a statement's parameters are held in memory on
 * both sides of that channel, and a batch that has to be retried row by row after a failure should
 * be a batch somebody can read in a log line.
 */
const rowsPerStatement = 200;

/** How long {@link Projection.rebuild} reads stored answers before letting anything else run. */
const sweepSliceMs = 20;

/** A list in {@link rowsPerStatement}-sized pieces, which is the unit every write below goes in. */
function inBatches<T>(items: readonly T[]): T[][] {
    const batches: T[][] = [];
    for (let at = 0; at < items.length; at += rowsPerStatement) {
        batches.push(items.slice(at, at + rowsPerStatement));
    }
    return batches;
}

/**
 * The condition every full container upsert is written under: **only when something is different.**
 *
 * `on conflict do update` with no condition writes a new version of the row whether or not a single
 * column moved — a new heap tuple, an entry in every index on the table, and in `search_document` a
 * recomputed `tsvector` into a GIN index and a trigram index — each of those pages then sealed and
 * written by `SealedFilesystem`. And the copy hears about the same rows again constantly: every
 * reconnection's push from its watermark, every walk page's listing of a changed container's
 * siblings, every launch's catch-up. Measured, re-applying 20,000 rows that had not changed wrote
 * **19 MB** through the push path and **89 MB** through the walk's, which is the disk being busy for
 * a copy that has nothing to do.
 *
 * `is distinct from` rather than `<>`, so a null on either side compares as a value.
 */
const unchangedContainer = `(container.parent_id, container.type, container.plugin_id, container.title, container.icon,
                    container.color, container.owner_id, container.sort_key, container.config, container.link_to,
                    container.has_children, container.permission, container.complete, container.created_at,
                    container.updated_at, container.source_created_at, container.source_updated_at,
                    container.deleted_at)
                   is distinct from
                   (excluded.parent_id, excluded.type, excluded.plugin_id, excluded.title, excluded.icon,
                    excluded.color, excluded.owner_id, excluded.sort_key, excluded.config, excluded.link_to,
                    excluded.has_children, excluded.permission, true, excluded.created_at,
                    excluded.updated_at, excluded.source_created_at, excluded.source_updated_at,
                    excluded.deleted_at)`;

/**
 * Turns what the server answered into the copy's rows and search index, batched off the request
 * path.
 */
export class Projection {
    private readonly queued = new Map<string, Harvested>();
    /** Containers whose text has changed under us and whose row needs its body read again. */
    private readonly bodies = new Set<string>();
    /** The platform's §5 text projection, per container, as `/api/containers/:id/text` answered it. */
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
     * Neither is derivable here. A §5 text projection is composed by the plugin that owns the type,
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
        const containers = options.asserted ? described : batchWithPendingEdits(described, this.pendingEdits());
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
                await this.rows(batch);
            } catch (error) {
                // The batch is the optimisation; the row is the behaviour. Anything a batch would not
                // take is retried one at a time below, where a single bad row costs only itself and
                // the level it belongs to.
                this.log.debug({ err: error, containers: batch.length }, "a batch of rows went in one at a time");
                await this.applyOneByOne(batch);
            }
        }
    }

    /** {@link apply}, for rows a batch would not take. Its error handling is the reason it exists. */
    private async applyOneByOne(containers: readonly Container[]): Promise<void> {
        for (const container of containers) {
            try {
                await this.row(container);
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
    /**
     * This container's children are now known in full — because there are none.
     *
     * For something just made. Without it the pane that opens on a new container asks for a listing
     * the model declines to answer, and the emptiest possible container reports a failure to be
     * empty. See `database.ts` on `listed`.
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

    /** One statement's worth of "this container references this blob, at this position". */
    private async attach(rows: readonly { id: string; position: number; blob: { id: string; body: string } }[]) {
        if (rows.length === 0) {
            return;
        }
        const params: unknown[] = [];
        const tuples = rows.map((row) => {
            const at = params.length;
            params.push(row.id, row.blob.id, row.position, row.blob.body);
            return `($${at + 1}, $${at + 2}, $${at + 3}, $${at + 4})`;
        });
        await this.db.write(
            `insert into container_blob (container_id, blob_id, position, body)
             values ${tuples.join(", ")}
             on conflict (container_id, blob_id) do update set
                position = excluded.position, body = excluded.body`,
            params
        );
    }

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
        // holding a batch that the other has already taken.
        this.flushing = (this.flushing ?? Promise.resolve()).then(() => this.drain());
        await this.flushing;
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
                        await this.deleteRows([id]).catch(() => undefined);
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
        this.timer ??= setTimeout(() => void this.flush().catch(() => undefined), flushAfterMs);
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

        /*
         * **In batches, and one at a time only when a batch would not go in.**
         *
         * A first copy projects five rows per container — the container, its search row, its text,
         * its attachments and its level — and every one of them used to be its own round trip to
         * PGlite. See {@link rowsPerStatement} for what that costs at the scale this has to reach.
         *
         * The per-container `try` that used to be here is not gone, it has moved: a batch that fails
         * is retried row by row, and the warning still names the container that could not be written.
         * That was the fix for a `try` around the whole drain, where one row the database would not
         * take threw away every row after it — and it stays true here, because a batch is only ever
         * an optimisation of the loop below it.
         */
        for (let at = 0; at < containers.length; at += rowsPerStatement) {
            const batch = containers.slice(at, at + rowsPerStatement);
            try {
                await this.rows(batch.map((container) => container.container).filter((row) => row !== undefined));
                await this.mentions(batch.filter((container) => !container.container));
                await this.searchable(batch);
            } catch (error) {
                this.log.debug({ err: error, containers: batch.length }, "a batch of rows went in one at a time");
                await this.projectOneByOne(batch);
            }
        }

        try {
            // `insert … on conflict` rather than an update: a level can be listed before anything has
            // described the parent itself, and the mark has to survive that order.
            await this.markManyListed([...levels]);

            await this.writeTexts(texts);

            if (attachments.length > 0) {
                await this.writeAttachments(attachments);
            }

            // After the listings, so a blob's own newer answer wins over a listing in the same burst.
            // See {@link blobRows}.
            await this.writeBlobRows(blobRows);

            await this.writeBodies(stale);
        } catch (error) {
            // A projection that cannot be written is a search that finds less, not an app that stops.
            this.log.warn({ err: error }, "could not write part of the projection");
        }
    }

    /** The projected texts, upserted only where something actually changed. */
    private async writeTexts(
        texts: readonly [string, { text: string; source: string; truncated: boolean }][]
    ): Promise<void> {
        for (const batch of inBatches([...texts])) {
            const params: unknown[] = [];
            const tuples = batch.map(([id, projected]) => {
                const at = params.length;
                params.push(id, projected.text, projected.source, projected.truncated);
                return `($${at + 1}, $${at + 2}, $${at + 3}, $${at + 4})`;
            });
            await this.db.write(
                `insert into container_text (container_id, text, source, truncated)
                     values ${tuples.join(", ")}
                     on conflict (container_id) do update set
                        text = excluded.text, source = excluded.source, truncated = excluded.truncated
                     where (container_text.text, container_text.source, container_text.truncated)
                           is distinct from (excluded.text, excluded.source, excluded.truncated)`,
                params
            );
        }
    }

    /** Attachment listings, each replaced whole and marked listed; a batch that fails goes row by row. */
    private async writeAttachments(attachments: readonly [string, { id: string; body: string }[]][]): Promise<void> {
        // Replaced whole rather than merged: the listing *is* the set, and a row left behind
        // is a card for an attachment somebody removed. Both statements, always, so that an
        // empty listing clears the container out.
        for (const batch of inBatches(attachments.map(([id]) => id))) {
            await this.db.write("delete from container_blob where container_id = any($1::uuid[])", [batch]);
            // And that a listing was taken at all, which an empty one cannot say through
            // `container_blob`. See `database.ts` on `container_blob_listed`.
            await this.db.write(
                `insert into container_blob_listed (container_id)
                         select unnest($1::uuid[]) on conflict (container_id) do nothing`,
                [batch]
            );
        }
        const rows = attachments.flatMap(([id, listing]) =>
            listing.map((row, position) => ({ id, position, blob: row }))
        );
        for (const batch of inBatches(rows)) {
            try {
                await this.attach(batch);
            } catch (error) {
                /*
                 * **The batch is the optimisation; the row is the behaviour** — the rule the
                 * container rows above already follow, and the one this write was missing.
                 *
                 * The deletes have all run by now, so anything this statement will not take is
                 * a container whose files have just been removed from the copy and not put
                 * back. Batched, one row Postgres refused cost the *whole* batch and then
                 * threw past the search bodies below: a finished copy with no attachments in
                 * it and one warning to say so. Row by row, it costs itself.
                 */
                this.log.debug({ err: error, rows: batch.length }, "a batch of blobs went in one at a time");
                for (const row of batch) {
                    try {
                        await this.attach([row]);
                    } catch (rowError) {
                        this.log.warn(
                            { err: rowError, containerId: row.id, blobId: row.blob.id },
                            "could not keep which blob a container references"
                        );
                    }
                }
            }
        }
    }

    /** A blob's own newer row, over every listing that names it. */
    private async writeBlobRows(blobRows: readonly [string, string][]): Promise<void> {
        for (const batch of inBatches(blobRows)) {
            await this.db.write(
                `update container_blob set body = fresh.body
                       from (select unnest($1::uuid[]) as blob_id, unnest($2::text[]) as body) fresh
                      where container_blob.blob_id = fresh.blob_id`,
                [batch.map(([blobId]) => blobId), batch.map(([, body]) => body)]
            );
        }
    }

    /** Search bodies from the CRDT, for containers that may not have a row yet. */
    private async writeBodies(stale: readonly string[]): Promise<void> {
        // `insert … on conflict` rather than an update: the CRDT can reach this peer before any
        // listing mentions the container, and text with no row to put it in is text that is not
        // findable until something else happens to mention it.
        const bodies = stale
            .map((id) => ({ id, text: this.body(id) }))
            .filter((row): row is { id: string; text: string } => row.text !== undefined);
        for (const batch of inBatches(bodies)) {
            const params: unknown[] = [];
            const tuples = batch.map((row) => {
                const at = params.length;
                params.push(row.id, row.text);
                return `($${at + 1}::uuid, $${at + 2}::text)`;
            });
            // With its dates, as every other write here does: the open used to fill a null in on
            // every launch, and no longer does (see `additions` in `database-engine.ts`). The
            // container's own when this machine holds it, and the column's default otherwise —
            // which is what that fill used to write.
            await this.db.write(
                `insert into search_document (container_id, type, title, body, shown_created_at, shown_updated_at)
                     select v.id, '', '', v.body,
                            coalesce(c.source_created_at, c.created_at, '-infinity'),
                            coalesce(c.source_updated_at, c.source_created_at, c.updated_at, '-infinity')
                       from (values ${tuples.join(", ")}) as v (id, body)
                       left join container c on c.id = v.id
                     on conflict (container_id) do update set body = excluded.body
                     where search_document.body is distinct from excluded.body`,
                params
            );
        }
    }

    /**
     * A container the server described in full, written as one.
     *
     * Unconditional: a complete answer is the best thing this table can hold about a row, and a later
     * one is a later complete answer. `complete` goes true here and nothing sets it back — a row that
     * has once been described in full is not un-described by being mentioned again.
     */
    private async row(container: Container): Promise<void> {
        await this.db.write(
            `insert into container (
                 id, parent_id, type, plugin_id, title, icon, color, owner_id, sort_key, config,
                 link_to, has_children, permission, complete, created_at, updated_at,
                 source_created_at, source_updated_at, deleted_at
             )
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, true, $14, $15, $16, $17, $18)
             on conflict (id) do update set
                parent_id = excluded.parent_id,
                type = excluded.type,
                plugin_id = excluded.plugin_id,
                title = excluded.title,
                icon = excluded.icon,
                color = excluded.color,
                owner_id = excluded.owner_id,
                sort_key = excluded.sort_key,
                config = excluded.config,
                link_to = excluded.link_to,
                has_children = excluded.has_children,
                permission = excluded.permission,
                complete = true,
                created_at = excluded.created_at,
                updated_at = excluded.updated_at,
                source_created_at = excluded.source_created_at,
                source_updated_at = excluded.source_updated_at,
                deleted_at = excluded.deleted_at
             where ${unchangedContainer}`,
            [
                container.id,
                container.parentId,
                // `?? ""` on the three not-null text columns, because {@link apply} is also fed by
                // `OfflineContainers`, whose rows come back out of a response cache that may hold an
                // answer written by a version of the platform with fewer fields in it. A null here
                // is a 502 on a rename; an empty string is a column nothing reads.
                container.type ?? "",
                container.pluginId ?? "",
                container.title ?? "",
                container.icon,
                container.color,
                container.ownerId,
                container.sortKey ?? "",
                // Text, and the bytes as they came. See `database.ts` on why this is not `jsonb`.
                container.config === null ? null : JSON.stringify(container.config),
                container.linkTo,
                container.hasChildren,
                container.permission,
                container.createdAt,
                container.updatedAt,
                // Null for anything made here, and for a row sent by a platform older than the two
                // columns — which reads as "this is from here", the honest answer in both cases.
                container.sourceCreatedAt ?? null,
                container.sourceUpdatedAt ?? null,
                container.deletedAt
            ]
        );
    }

    /**
     * {@link row}, for several at once — the same statement with more tuples in it.
     *
     * The columns and the conflict clause are the ones above, deliberately duplicated rather than
     * generated: this is the read surface's own table, and a statement somebody can read beside the
     * single-row one is worth more than the seventeen column names it repeats. `complete` is a
     * literal in both, because a row written from a complete answer is complete by construction.
     */
    private async rows(containers: readonly Container[]): Promise<void> {
        if (containers.length === 0) {
            return;
        }
        const params: unknown[] = [];
        const tuples = containers.map((container) => {
            const values = [
                container.id,
                container.parentId,
                container.type ?? "",
                container.pluginId ?? "",
                container.title ?? "",
                container.icon,
                container.color,
                container.ownerId,
                container.sortKey ?? "",
                container.config === null ? null : JSON.stringify(container.config),
                container.linkTo,
                container.hasChildren,
                container.permission,
                container.createdAt,
                container.updatedAt,
                container.sourceCreatedAt ?? null,
                container.sourceUpdatedAt ?? null,
                container.deletedAt
            ];
            const at = params.length;
            params.push(...values);
            const holder = values.map((_, index) => `$${at + index + 1}`);
            return `(${holder.slice(0, 13).join(", ")}, true, ${holder.slice(13).join(", ")})`;
        });
        await this.db.write(
            `insert into container (
                 id, parent_id, type, plugin_id, title, icon, color, owner_id, sort_key, config,
                 link_to, has_children, permission, complete, created_at, updated_at,
                 source_created_at, source_updated_at, deleted_at
             )
             values ${tuples.join(", ")}
             on conflict (id) do update set
                parent_id = excluded.parent_id,
                type = excluded.type,
                plugin_id = excluded.plugin_id,
                title = excluded.title,
                icon = excluded.icon,
                color = excluded.color,
                owner_id = excluded.owner_id,
                sort_key = excluded.sort_key,
                config = excluded.config,
                link_to = excluded.link_to,
                has_children = excluded.has_children,
                permission = excluded.permission,
                complete = true,
                created_at = excluded.created_at,
                updated_at = excluded.updated_at,
                source_created_at = excluded.source_created_at,
                source_updated_at = excluded.source_updated_at,
                deleted_at = excluded.deleted_at
             where ${unchangedContainer}`,
            params
        );
    }

    /**
     * A container something merely *mentioned* — a search hit, an embed card, a plugin's payload.
     *
     * `where not container.complete` is the whole of the rule: this may create a row and may correct
     * one of its own kind, and may not touch a row the server described in full. Without it a search
     * answer listing three fields would quietly blank the `permission` and `sortKey` of a container
     * a listing had just delivered properly, and the read path would start serving containers with
     * invented columns — which is the derived authority `database.ts` forbids.
     */
    private async mention(container: Harvested): Promise<void> {
        await this.db.write(
            `insert into container (id, parent_id, type, title, icon, deleted_at, updated_at)
             values ($1, $2, $3, $4, $5, $6, $7)
             on conflict (id) do update set
                parent_id = excluded.parent_id,
                type = excluded.type,
                title = excluded.title,
                icon = excluded.icon,
                deleted_at = excluded.deleted_at,
                updated_at = excluded.updated_at
             where not container.complete
               and (container.parent_id, container.type, container.title, container.icon,
                    container.deleted_at, container.updated_at)
                   is distinct from
                   (excluded.parent_id, excluded.type, excluded.title, excluded.icon,
                    excluded.deleted_at, excluded.updated_at)`,
            [
                container.id,
                container.parentId,
                container.type,
                container.title,
                container.icon,
                container.deletedAt,
                container.updatedAt
            ]
        );
    }

    /** {@link mention}, for several at once. The `where not container.complete` rule is per row. */
    private async mentions(containers: readonly Harvested[]): Promise<void> {
        if (containers.length === 0) {
            return;
        }
        const params: unknown[] = [];
        const tuples = containers.map((container) => {
            const values = [
                container.id,
                container.parentId,
                container.type,
                container.title,
                container.icon,
                container.deletedAt,
                container.updatedAt
            ];
            const at = params.length;
            params.push(...values);
            return `(${values.map((_, index) => `$${at + index + 1}`).join(", ")})`;
        });
        await this.db.write(
            `insert into container (id, parent_id, type, title, icon, deleted_at, updated_at)
             values ${tuples.join(", ")}
             on conflict (id) do update set
                parent_id = excluded.parent_id,
                type = excluded.type,
                title = excluded.title,
                icon = excluded.icon,
                deleted_at = excluded.deleted_at,
                updated_at = excluded.updated_at
             where not container.complete
               and (container.parent_id, container.type, container.title, container.icon,
                    container.deleted_at, container.updated_at)
                   is distinct from
                   (excluded.parent_id, excluded.type, excluded.title, excluded.icon,
                    excluded.deleted_at, excluded.updated_at)`,
            params
        );
    }

    /**
     * The searchable rows, written **without** touching the body.
     *
     * A listing arriving must not wipe text that a CRDT put there: the two arrive from different
     * places at different times, and the last one in would otherwise win. So a new row starts with an
     * empty body and an existing one keeps whatever it has, and the body is only ever written by
     * {@link body}.
     */
    private async searchable(containers: readonly Harvested[]): Promise<void> {
        if (containers.length === 0) {
            return;
        }
        const ids = containers.map((container) => container.id);
        const before = await this.db.query<{ container_id: string; title: string; path: string }>(
            "select container_id, title, path from search_document where container_id = any($1::uuid[])",
            [ids]
        );
        await this.writeSearchable(containers);

        /*
         * The paths (`search_document.path`, `refreshPathsSql`). Each row's own, from the tree as it now
         * stands — `container` is written before this runs — and then, for a row whose name or place
         * changed, everything beneath it. Only then: a room's unread count is re-sent far more often
         * than the room is renamed, and walking its messages each time would be most of the copy's work.
         */
        await this.db.write(refreshPathsSql("$1::uuid[]", false), [ids]);
        if (before.length === 0) {
            return;
        }
        const after = new Map(
            (
                await this.db.query<{ container_id: string; path: string }>(
                    "select container_id, path from search_document where container_id = any($1::uuid[])",
                    [before.map((row) => row.container_id)]
                )
            ).map((row) => [row.container_id, row.path])
        );
        const titles = new Map(containers.map((container) => [container.id, container.title]));
        const changed = before
            .filter((row) => row.title !== titles.get(row.container_id) || row.path !== after.get(row.container_id))
            .map((row) => row.container_id);
        if (changed.length > 0) {
            await this.db.write(refreshPathsSql("$1::uuid[]", true), [changed]);
        }
    }

    private async writeSearchable(containers: readonly Harvested[]): Promise<void> {
        const params: unknown[] = [];
        const tuples = containers.map((container) => {
            const at = params.length;
            params.push(
                container.id,
                container.type,
                container.title,
                container.updatedAt,
                container.shownCreatedAt,
                container.shownUpdatedAt
            );
            return `($${at + 1}, $${at + 2}, $${at + 3}, $${at + 4}, $${at + 5}, $${at + 6})`;
        });
        await this.db.write(
            `insert into search_document (container_id, type, title, updated_at, shown_created_at, shown_updated_at)
             values ${tuples.join(", ")}
             on conflict (container_id) do update set
                type = excluded.type,
                title = excluded.title,
                updated_at = excluded.updated_at,
                shown_created_at = excluded.shown_created_at,
                shown_updated_at = excluded.shown_updated_at
             where (search_document.type, search_document.title, search_document.updated_at,
                    search_document.shown_created_at, search_document.shown_updated_at)
                   is distinct from
                   (excluded.type, excluded.title, excluded.updated_at,
                    excluded.shown_created_at, excluded.shown_updated_at)`,
            params
        );
    }

    /**
     * A batch the database would not take, row by row.
     *
     * The behaviour the batch is an optimisation of: one row that cannot be written costs only
     * itself, and says which one it was. See {@link drain}.
     */
    private async projectOneByOne(containers: readonly Harvested[]): Promise<void> {
        for (const container of containers) {
            try {
                if (container.container) {
                    await this.row(container.container);
                } else {
                    await this.mention(container);
                }
                await this.searchable([container]);
            } catch (error) {
                this.log.warn({ err: error, containerId: container.id }, "could not project a container");
            }
        }
    }

    /** The text this peer holds for a container, or `undefined` when it holds none. */
    private body(containerId: string): string | undefined {
        if (!this.documents.has(containerId, "content")) {
            return undefined;
        }
        try {
            return this.documents.text(containerId);
        } catch (error) {
            this.log.debug({ err: error, containerId }, "could not read a document for the index");
            return undefined;
        }
    }
}

/**
 * Every container-shaped object anywhere in a stored answer, however it was wrapped.
 *
 * `{ items: [...] }` is a page of children, `{ hits: [...] }` is a search answer, a container is
 * itself, and a workspace holds a tree of them. Rather than name those shapes — which would make this
 * a second copy of the platform's DTOs, out of date the first time one changes — anything with an
 * `id`, a `type` and a `title` is taken as a container and everything else is descended into.
 */
export function harvest(value: unknown): Harvested[] {
    if (Array.isArray(value)) {
        return value.flatMap(harvest);
    }
    if (typeof value !== "object" || value === null) {
        return [];
    }
    const record = value as Record<string, unknown>;
    const found: Harvested[] = [];
    if (typeof record.id === "string" && typeof record.type === "string" && typeof record.title === "string") {
        found.push({
            id: record.id,
            parentId: typeof record.parentId === "string" ? record.parentId : null,
            type: record.type,
            title: record.title,
            icon: typeof record.icon === "string" ? record.icon : null,
            deletedAt: typeof record.deletedAt === "string" ? record.deletedAt : null,
            // A container with no timestamp sorts last rather than *now*: an empty query is answered
            // "most recently changed first", and a missing value that read as the present would put
            // whatever the harvest understood least at the top of it.
            updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : new Date(0).toISOString(),
            ...shownDates(record),
            container: whole(record)
        });
    }
    for (const nested of Object.values(record)) {
        if (Array.isArray(nested) || (typeof nested === "object" && nested !== null)) {
            found.push(...harvest(nested));
        }
    }
    return found;
}

/**
 * The two dates the index sorts and filters by, out of whatever shape the answer had.
 *
 * A **container** carries all four and the rule is the platform's own: the source's date where there
 * is one, ours otherwise. A **search hit** carries two that the server has already resolved this way,
 * and no source pair — so the same expression reads them unchanged. Anything else is a mention with
 * one timestamp at best, and falls back to it.
 */
function shownDates(record: Record<string, unknown>): { shownCreatedAt: string; shownUpdatedAt: string } {
    const at = (key: string): string | undefined =>
        typeof record[key] === "string" ? (record[key] as string) : undefined;
    const epoch = new Date(0).toISOString();
    const updated = at("sourceUpdatedAt") ?? at("sourceCreatedAt") ?? at("updatedAt") ?? epoch;
    return { shownCreatedAt: at("sourceCreatedAt") ?? at("createdAt") ?? updated, shownUpdatedAt: updated };
}

/**
 * The DTO, when this object is one — decided by **the platform's own schema** and not by a second
 * list of field names here.
 *
 * That is the point of parsing rather than picking: a column added to a container reaches this table
 * the day the schema gains it, and a shape that merely resembles a container fails to parse instead
 * of arriving as one with invented columns. `snapshot.ts` used to keep a second hand-written version
 * of this and the two had already drifted by four fields.
 *
 * Gated on `permission` first because {@link harvest} calls this for every object in every response
 * it sees, and a `safeParse` per node of a five-hundred-item listing is not free. Nothing but a
 * container DTO carries a `permission` beside an `id`, and a partial mention never carries one.
 */
function whole(record: Record<string, unknown>): Container | undefined {
    if (typeof record.permission !== "string" || typeof record.sortKey !== "string") {
        return undefined;
    }
    const parsed = containerSchema.safeParse(record);
    return parsed.success ? parsed.data : undefined;
}
