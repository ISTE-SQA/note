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

/** A container as a stored answer describes it. Only the fields a projection has a column for. */
interface Harvested {
    id: string;
    parentId: string | null;
    type: string;
    title: string;
    icon: string | null;
    deletedAt: string | null;
    updatedAt: string;
}

/** How long a burst of responses is allowed to accumulate before it reaches the database. */
const flushAfterMs = 750;

export class Projection {
    private readonly queued = new Map<string, Harvested>();
    /** Containers whose text has changed under us and whose row needs its body read again. */
    private readonly bodies = new Set<string>();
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
    absorb(contentType: string, body: Buffer): void {
        if (!contentType.includes("json")) {
            return;
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(body.toString("utf8"));
        } catch {
            return;
        }
        for (const container of harvest(parsed)) {
            this.queued.set(container.id, container);
        }
        this.later();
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
                this.absorb(held.contentType, held.body);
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
        await this.db.write("delete from container where id = $1", [containerId]);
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
        if (containers.length === 0 && stale.length === 0) {
            return;
        }

        try {
            for (const container of containers) {
                await this.db.write(
                    `insert into container (id, parent_id, type, title, icon, deleted_at, updated_at)
                     values ($1, $2, $3, $4, $5, $6, $7)
                     on conflict (id) do update set
                        parent_id = excluded.parent_id,
                        type = excluded.type,
                        title = excluded.title,
                        icon = excluded.icon,
                        deleted_at = excluded.deleted_at,
                        updated_at = excluded.updated_at`,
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
function harvest(value: unknown): Harvested[] {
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
            updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : new Date(0).toISOString()
        });
    }
    for (const nested of Object.values(record)) {
        if (Array.isArray(nested) || (typeof nested === "object" && nested !== null)) {
            found.push(...harvest(nested));
        }
    }
    return found;
}
