import { blobSchema, containerSchema, containerTextSchema, match, type Container } from "@note/protocol";
import type { LocalDatabase } from "./database.js";
import type { LocalStore } from "./store.js";
import type { LocalDocuments } from "../sync/documents.js";
import type { Logger } from "../logger.js";

/**
 * Turning what the server said into rows (ADR 0061).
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
 * offline index and the honest half of ADR 0044 that ADR 0061 does not change.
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
    container: Container | undefined;
}

/** How long a burst of responses is allowed to accumulate before it reaches the database. */
const flushAfterMs = 750;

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
    private timer: ReturnType<typeof setTimeout> | undefined;
    private flushing: Promise<void> | undefined;

    constructor(
        private readonly db: LocalDatabase,
        private readonly store: LocalStore,
        private readonly documents: LocalDocuments,
        private readonly log: Logger
    ) {}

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
            for (const row of parsed) {
                const blob = blobSchema.safeParse(row);
                if (blob.success) {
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
     */
    async rebuild(): Promise<void> {
        const started = Date.now();
        for (const path of this.store.paths()) {
            const held = this.store.get(path);
            if (held) {
                this.absorb(held.contentType, held.body, path);
            }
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
     * with no server (ADR 0046) — a container created offline has to appear in its parent's listing
     * at once, or the gesture looks like it failed. The change feed uses it for rows the server has
     * pushed. Neither goes through {@link absorb}, because neither is a response.
     *
     * Written straight through rather than queued: the caller is about to answer a request with this
     * row, and a listing read half a second later that does not have it in is the bug this exists to
     * close.
     */
    async apply(containers: readonly Container[]): Promise<void> {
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
        for (const containerId of containerIds) {
            await this.markListed(containerId);
        }
    }

    async markListed(containerId: string): Promise<void> {
        await this.db.write(
            `insert into container (id, type, listed) values ($1, '', true)
             on conflict (id) do update set listed = true`,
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
     * For the one thing the change feed cannot say: a share that was withdrawn (ADR 0125). The server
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
     * **This existed, was correct, and was called by nothing** until ADR 0124 — which is why the copy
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
        await this.db.write("delete from container where id = $1", [containerId]);
        await this.db.write("delete from container_text where container_id = $1", [containerId]);
        await this.db.write("delete from container_blob where container_id = $1", [containerId]);
        await this.db.write("delete from search_document where container_id = $1", [containerId]);
    }

    // --- internals --------------------------------------------------------------------------------

    private later(): void {
        this.timer ??= setTimeout(() => void this.flush().catch(() => undefined), flushAfterMs);
        this.timer.unref?.();
    }

    private async drain(): Promise<void> {
        const containers = [...this.queued.values()];
        this.queued.clear();
        const stale = [...this.bodies];
        this.bodies.clear();
        const texts = [...this.texts];
        this.texts.clear();
        const attachments = [...this.attachments];
        this.attachments.clear();
        const levels = [...this.levels];
        this.levels.clear();
        if (
            containers.length === 0 &&
            stale.length === 0 &&
            texts.length === 0 &&
            attachments.length === 0 &&
            levels.length === 0
        ) {
            return;
        }

        for (const container of containers) {
            try {
                if (container.container) {
                    await this.row(container.container);
                } else {
                    await this.mention(container);
                }
                /**
                 * The searchable row, written **without** touching the body.
                 *
                 * A listing arriving must not wipe text that a CRDT put there: the two arrive from
                 * different places at different times, and the last one in would otherwise win. So a
                 * new row starts with an empty body and an existing one keeps whatever it has, and
                 * the body is only ever written by {@link body}.
                 */
                await this.db.write(
                    `insert into search_document (container_id, type, title, updated_at)
                     values ($1, $2, $3, $4)
                     on conflict (container_id) do update set
                        type = excluded.type,
                        title = excluded.title,
                        updated_at = excluded.updated_at`,
                    [container.id, container.type, container.title, container.updatedAt]
                );
            } catch (error) {
                /*
                 * **Per container, and that is the whole point of the try being here.**
                 *
                 * It used to wrap the entire drain, so one row the database would not take threw
                 * away every row after it in the same batch — silently, with a single warning that
                 * named neither the container nor how many had been lost with it. That is survivable
                 * for an index and not for a read surface: the rows dropped this way are exactly the
                 * ones a listing is then quietly missing.
                 */
                this.log.warn({ err: error, containerId: container.id }, "could not project a container");
            }
        }

        try {
            for (const id of levels) {
                // `insert … on conflict` rather than an update: a level can be listed before anything
                // has described the parent itself, and the mark has to survive that order.
                await this.db.write(
                    `insert into container (id, type, listed) values ($1, '', true)
                     on conflict (id) do update set listed = true`,
                    [id]
                );
            }

            for (const [id, projected] of texts) {
                await this.db.write(
                    `insert into container_text (container_id, text, source, truncated)
                     values ($1, $2, $3, $4)
                     on conflict (container_id) do update set
                        text = excluded.text, source = excluded.source, truncated = excluded.truncated`,
                    [id, projected.text, projected.source, projected.truncated]
                );
            }

            for (const [id, rows] of attachments) {
                // Replaced whole rather than merged: the listing *is* the set, and a row left behind
                // is a card for an attachment somebody removed. Both statements, always, so that an
                // empty listing clears the container out.
                await this.db.write("delete from container_blob where container_id = $1", [id]);
                for (const [position, row] of rows.entries()) {
                    await this.db.write(
                        `insert into container_blob (container_id, blob_id, position, body)
                         values ($1, $2, $3, $4)
                         on conflict (container_id, blob_id) do update set
                            position = excluded.position, body = excluded.body`,
                        [id, row.id, position, row.body]
                    );
                }
            }

            for (const id of stale) {
                const text = this.body(id);
                if (text === undefined) {
                    continue;
                }
                // `insert … on conflict` rather than an update: the CRDT can reach this peer before
                // any listing mentions the container, and text with no row to put it in is text that
                // is not findable until something else happens to mention it.
                await this.db.write(
                    `insert into search_document (container_id, type, title, body)
                     values ($1, '', '', $2)
                     on conflict (container_id) do update set body = excluded.body`,
                    [id, text]
                );
            }
        } catch (error) {
            // A projection that cannot be written is a search that finds less, not an app that stops.
            this.log.warn({ err: error }, "could not write part of the projection");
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
                 link_to, has_children, permission, complete, created_at, updated_at, deleted_at
             )
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, true, $14, $15, $16)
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
                deleted_at = excluded.deleted_at`,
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
                container.deletedAt
            ]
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
             where not container.complete`,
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

    /** The text this peer holds for a container, or `undefined` when it holds none. */
    private body(containerId: string): string | undefined {
        if (!this.documents.has(containerId, "content")) {
            return undefined;
        }
        try {
            return this.documents.open(containerId, "content").getText("content").toString();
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
