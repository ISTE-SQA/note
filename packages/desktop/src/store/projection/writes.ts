import type { Container } from "@note/protocol";
import { refreshPathsSql } from "@note/search-sql";
import type { Logger } from "../../logger.js";
import type { LocalDatabase } from "../database.js";
import type { Harvested } from "./harvest.js";

/**
 * The statements the projection writes with (ADR 0041).
 *
 * `projection.ts` decides *what* to write and when — the queue, the timer, the sweep, the forgets.
 * This is how each kind of row goes into the database: a container described in full or merely
 * mentioned, its search row and its paths, its text projection, its attachments, a blob's newer row and a
 * body read from the CRDT. Every one is batched {@link rowsPerStatement} at a time and conditional
 * on something having changed, and the container writes fall back to one row at a time when a
 * batch will not go in. A module of its own because it is the SQL and nothing else: no state, the
 * database and a logger passed in.
 */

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
export const rowsPerStatement = 200;

/** A list in {@link rowsPerStatement}-sized pieces, which is the unit every write below goes in. */
export function inBatches<T>(items: readonly T[]): T[][] {
    const batches: T[][] = [];
    for (let at = 0; at < items.length; at += rowsPerStatement) {
        batches.push(items.slice(at, at + rowsPerStatement));
    }
    return batches;
}

/**
 * A full container's bind values, in the column order of the {@link writeRow} and {@link writeRows}
 * upserts (`complete` is a literal there and has no value here).
 */
function containerValues(container: Container): unknown[] {
    return [
        container.id,
        container.parentId,
        // `?? ""` on the three not-null text columns, because `Projection.apply` (projection.ts) is also fed by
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
        container.deletedAt,
        // Null from a platform older than the field, and from a row this machine is asserting.
        container.rev ?? null
    ];
}

/** Appends `values` to `params` and returns their placeholders, `$n` numbered on from where `params` stood. */
function bindAll(params: unknown[], values: readonly unknown[]): string[] {
    const at = params.length;
    params.push(...values);
    return values.map((_, index) => `$${at + index + 1}`);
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
                    container.deleted_at, container.rev)
                   is distinct from
                   (excluded.parent_id, excluded.type, excluded.plugin_id, excluded.title, excluded.icon,
                    excluded.color, excluded.owner_id, excluded.sort_key, excluded.config, excluded.link_to,
                    excluded.has_children, excluded.permission, true, excluded.created_at,
                    excluded.updated_at, excluded.source_created_at, excluded.source_updated_at,
                    excluded.deleted_at, coalesce(excluded.rev, container.rev))`;

/**
 * And the other condition: **never an older row over a newer one** (2026-12-14).
 *
 * Rows arrive out of order. A catch-up page read before a change can be delivered after that
 * change's live frame, and the walk's listings and the permission refresh's batch reads race the
 * push — so a copy that took rows as they came put the older one back, and kept it until the row
 * next changed, answering the windows with it all the while. `rev` is the row's place on the
 * instance's clock (`containerSchema.rev`), so a row whose `rev` is lower than the one held is
 * refused. An equal one is taken: a grant or a child arriving does not move `rev`, and the later
 * answer is the one with the reader's current `permission` and `hasChildren`. A row without one — an
 * older server, a row this machine asserts — is taken as it always was, and keeps the held `rev`.
 */
const notOlder = "(excluded.rev is null or container.rev is null or excluded.rev >= container.rev)";

/**
 * A container the server described in full, written as one.
 *
 * Unconditional: a complete answer is the best thing this table can hold about a row, and a later
 * one is a later complete answer. `complete` goes true here and nothing sets it back — a row that
 * has once been described in full is not un-described by being mentioned again.
 */
export async function writeRow(db: LocalDatabase, container: Container): Promise<void> {
    await db.write(
        `insert into container (
                 id, parent_id, type, plugin_id, title, icon, color, owner_id, sort_key, config,
                 link_to, has_children, permission, complete, created_at, updated_at,
                 source_created_at, source_updated_at, deleted_at, rev
             )
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, true, $14, $15, $16, $17, $18, $19)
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
                deleted_at = excluded.deleted_at,
                rev = coalesce(excluded.rev, container.rev)
             where ${notOlder} and ${unchangedContainer}`,
        containerValues(container)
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
export async function writeRows(db: LocalDatabase, containers: readonly Container[]): Promise<void> {
    if (containers.length === 0) {
        return;
    }
    const params: unknown[] = [];
    const tuples = containers.map((container) => {
        const holder = bindAll(params, containerValues(container));
        return `(${holder.slice(0, 13).join(", ")}, true, ${holder.slice(13).join(", ")})`;
    });
    await db.write(
        `insert into container (
                 id, parent_id, type, plugin_id, title, icon, color, owner_id, sort_key, config,
                 link_to, has_children, permission, complete, created_at, updated_at,
                 source_created_at, source_updated_at, deleted_at, rev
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
                deleted_at = excluded.deleted_at,
                rev = coalesce(excluded.rev, container.rev)
             where ${notOlder} and ${unchangedContainer}`,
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
async function mention(db: LocalDatabase, container: Harvested): Promise<void> {
    await db.write(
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
async function mentions(db: LocalDatabase, containers: readonly Harvested[]): Promise<void> {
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
        return `(${bindAll(params, values).join(", ")})`;
    });
    await db.write(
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
async function searchable(db: LocalDatabase, containers: readonly Harvested[]): Promise<void> {
    if (containers.length === 0) {
        return;
    }
    await refreshingPaths(
        db,
        containers.map((container) => container.id),
        () => writeSearchable(db, containers)
    );
}

/**
 * The search rows of containers the copy already holds, brought level with the container table after
 * a write that did not come through a harvest: a row the server **pushed** (`Projection.apply`). The
 * container took the rename at once and offline search showed it, but matched on the old title until
 * the next harvest that mentioned the container. Only rows that exist are touched; what is searchable
 * at all is still the harvest's to decide.
 */
export async function followSearchRows(db: LocalDatabase, ids: readonly string[]): Promise<void> {
    const held =
        ids.length === 0
            ? []
            : (
                  await db.query<{ container_id: string }>(
                      "select container_id from search_document where container_id = any($1::uuid[])",
                      [ids]
                  )
              ).map((row) => row.container_id);
    if (held.length === 0) {
        // Nothing to bring level, and no statement for it: a push is often thousands of rows.
        return;
    }
    await refreshingPaths(db, held, () =>
        db.write(
            `update search_document s
                set type = c.type, title = c.title, updated_at = c.updated_at,
                    shown_created_at = coalesce(c.source_created_at, c.created_at, s.shown_created_at),
                    shown_updated_at = coalesce(c.source_updated_at, c.source_created_at, c.updated_at, s.shown_updated_at)
               from container c
              where c.id = s.container_id and c.complete and s.container_id = any($1::uuid[])
                and (s.type, s.title, s.updated_at) is distinct from (c.type, c.title, c.updated_at)`,
            [held]
        )
    );
}

/**
 * Runs `write` over the search rows of `ids`, then refreshes their paths (`search_document.path`,
 * `refreshPathsSql`): each row's own, from the tree as it now stands — `container` is written before
 * this runs — and then, for a row whose name or place changed, everything beneath it. Only then: a
 * room's unread count is re-sent far more often than the room is renamed, and walking its messages
 * each time would be most of the copy's work.
 */
async function refreshingPaths(
    db: LocalDatabase,
    ids: readonly string[],
    write: () => Promise<unknown>
): Promise<void> {
    const read = (among: readonly string[]) =>
        db.query<{ container_id: string; title: string; path: string }>(
            "select container_id, title, path from search_document where container_id = any($1::uuid[])",
            [among]
        );
    const before = await read(ids);
    await write();
    await db.write(refreshPathsSql("$1::uuid[]", false), [ids]);
    if (before.length === 0) {
        return;
    }
    // The titles as written, not as sent: a row the copy holds in full keeps its own (see below).
    const after = new Map((await read(before.map((row) => row.container_id))).map((row) => [row.container_id, row]));
    const changed = before
        .filter((row) => {
            const now = after.get(row.container_id);
            return row.title !== now?.title || row.path !== now?.path;
        })
        .map((row) => row.container_id);
    if (changed.length > 0) {
        await db.write(refreshPathsSql("$1::uuid[]", true), [changed]);
    }
}

/**
 * The search rows themselves, **as the container table has them** wherever it holds the row in full
 * (2026-12-14).
 *
 * The container upsert refuses a row older than the one it holds (`notOlder`), and a mention may not
 * touch a complete row at all. This write used to take the title it was handed regardless, so the
 * same out-of-order catch-up page that the container table refused still put the old name back into
 * offline search — and a search hit from a server index that had not caught up with a rename did the
 * same. Reading the complete row back, which `writeRows` has just written or kept, makes the search
 * row say what the container says: newer, or asserted here, never older. A mention of a container
 * the copy does not hold in full is taken as it comes, as it always was.
 */
async function writeSearchable(db: LocalDatabase, containers: readonly Harvested[]): Promise<void> {
    const params: unknown[] = [];
    const tuples = containers.map((container) => {
        const [id, type, title, updated, created, shown] = bindAll(params, [
            container.id,
            container.type,
            container.title,
            container.updatedAt,
            container.shownCreatedAt,
            container.shownUpdatedAt
        ]);
        return `(${id}::uuid, ${type}::text, ${title}::text, ${updated}::timestamptz, ${created}::timestamptz, ${shown}::timestamptz)`;
    });
    await db.write(
        `insert into search_document (container_id, type, title, updated_at, shown_created_at, shown_updated_at)
             select v.id, coalesce(c.type, v.type), coalesce(c.title, v.title), coalesce(c.updated_at, v.updated_at),
                    coalesce(c.source_created_at, c.created_at, v.shown_created_at),
                    coalesce(c.source_updated_at, c.source_created_at, c.updated_at, v.shown_updated_at)
               from (values ${tuples.join(", ")}) as v (id, type, title, updated_at, shown_created_at, shown_updated_at)
               left join container c on c.id = v.id and c.complete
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
 * itself, and says which one it was. See `Projection.drain` (projection.ts).
 */
async function projectOneByOne(db: LocalDatabase, log: Logger, containers: readonly Harvested[]): Promise<void> {
    for (const container of containers) {
        try {
            if (container.container) {
                await writeRow(db, container.container);
            } else {
                await mention(db, container);
            }
            await searchable(db, [container]);
        } catch (error) {
            log.warn({ err: error, containerId: container.id }, "could not project a container");
        }
    }
}

/** The drained containers, batch by batch; a batch the database refuses is written again one row at a time. */
export async function writeContainers(db: LocalDatabase, log: Logger, containers: readonly Harvested[]): Promise<void> {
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
            await writeRows(
                db,
                batch.map((container) => container.container).filter((row) => row !== undefined)
            );
            await mentions(
                db,
                batch.filter((container) => !container.container)
            );
            await searchable(db, batch);
        } catch (error) {
            log.debug({ err: error, containers: batch.length }, "a batch of rows went in one at a time");
            await projectOneByOne(db, log, batch);
        }
    }
}

/** The projected texts, upserted only where something actually changed. */
export async function writeTexts(
    db: LocalDatabase,
    texts: readonly [string, { text: string; source: string; truncated: boolean }][]
): Promise<void> {
    for (const batch of inBatches([...texts])) {
        const params: unknown[] = [];
        const tuples = batch.map(([id, projected]) => {
            const at = params.length;
            params.push(id, projected.text, projected.source, projected.truncated);
            return `($${at + 1}, $${at + 2}, $${at + 3}, $${at + 4})`;
        });
        await db.write(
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

/** One statement's worth of "this container references this blob, at this position". */
async function attach(
    db: LocalDatabase,
    rows: readonly { id: string; position: number; blob: { id: string; body: string } }[]
): Promise<void> {
    if (rows.length === 0) {
        return;
    }
    const params: unknown[] = [];
    const tuples = rows.map((row) => {
        const at = params.length;
        params.push(row.id, row.blob.id, row.position, row.blob.body);
        return `($${at + 1}, $${at + 2}, $${at + 3}, $${at + 4})`;
    });
    await db.write(
        `insert into container_blob (container_id, blob_id, position, body)
             values ${tuples.join(", ")}
             on conflict (container_id, blob_id) do update set
                position = excluded.position, body = excluded.body`,
        params
    );
}

/** Attachment listings, each replaced whole and marked listed; a batch that fails goes row by row. */
export async function writeAttachments(
    db: LocalDatabase,
    log: Logger,
    attachments: readonly [string, { id: string; body: string }[]][]
): Promise<void> {
    // Replaced whole rather than merged: the listing *is* the set, and a row left behind
    // is a card for an attachment somebody removed. Both statements, always, so that an
    // empty listing clears the container out.
    for (const batch of inBatches(attachments.map(([id]) => id))) {
        await db.write("delete from container_blob where container_id = any($1::uuid[])", [batch]);
        // And that a listing was taken at all, which an empty one cannot say through
        // `container_blob`. See `database.ts` on `container_blob_listed`.
        await db.write(
            `insert into container_blob_listed (container_id)
                         select unnest($1::uuid[]) on conflict (container_id) do nothing`,
            [batch]
        );
    }
    const rows = attachments.flatMap(([id, listing]) => listing.map((row, position) => ({ id, position, blob: row })));
    for (const batch of inBatches(rows)) {
        try {
            await attach(db, batch);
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
            log.debug({ err: error, rows: batch.length }, "a batch of blobs went in one at a time");
            for (const row of batch) {
                try {
                    await attach(db, [row]);
                } catch (rowError) {
                    log.warn(
                        { err: rowError, containerId: row.id, blobId: row.blob.id },
                        "could not keep which blob a container references"
                    );
                }
            }
        }
    }
}

/** A blob's own newer row, over every listing that names it. */
export async function writeBlobRows(db: LocalDatabase, blobRows: readonly [string, string][]): Promise<void> {
    for (const batch of inBatches(blobRows)) {
        await db.write(
            `update container_blob set body = fresh.body
                       from (select unnest($1::uuid[]) as blob_id, unnest($2::text[]) as body) fresh
                      where container_blob.blob_id = fresh.blob_id`,
            [batch.map(([blobId]) => blobId), batch.map(([, body]) => body)]
        );
    }
}

/** Search bodies from the CRDT, for containers that may not have a row yet. */
export async function writeBodies(
    db: LocalDatabase,
    stale: readonly string[],
    body: (containerId: string) => string | undefined
): Promise<void> {
    // `insert … on conflict` rather than an update: the CRDT can reach this peer before any
    // listing mentions the container, and text with no row to put it in is text that is not
    // findable until something else happens to mention it.
    const bodies = stale
        .map((id) => ({ id, text: body(id) }))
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
        await db.write(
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
