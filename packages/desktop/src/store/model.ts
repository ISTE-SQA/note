import type { Container, ContainerText } from "@note/protocol";
import type { LocalDatabase } from "./database.js";

/**
 * Container reads answered from rows, rather than replayed from the URL they arrived on
 * (ADR 0135, superseding the container half of ADR 0041).
 *
 * ### What this replaces, and why it was wrong
 *
 * The copy is a map from request to answer: a sealed response body keyed by `pathname + search`. For
 * a *blob* that is exactly right — a request for bytes is the same request every time. For a
 * container it is wrong in a way that produced no error anybody could act on, because the shape of
 * the question and the shape of the answer are not the same shape. The same level of the same tree
 * is four different keys depending on who is asking (`?limit=200` for the sidebar, `?limit=500` for
 * three plugin views, `?sort=tree&dir=asc` for one caller that had to be told to stop sending it),
 * a batch read names its subjects in the query string so no walk can ever have fetched the URL a
 * later render asks with, and a listing could only be handed back in the pages it was fetched in.
 *
 * Rows have none of those properties. A level held here answers any paging of itself, in any order,
 * under any filter, because the question is asked of the data rather than of a cache key.
 *
 * ### The rule this inherits
 *
 * **Remembering, never deciding.** There is no ACL here and there must never be one: a row is in this
 * database because the server sent it to this account, which is the whole of its authority. So
 * `permission` is read out of the row rather than resolved, an id this machine does not hold is
 * *absent* rather than refused, and the two places where the server's answer depends on something
 * only the server knows are the two places this declines to answer at all — see {@link children} on
 * `listed`, and `database.ts` on `complete`.
 *
 * ### Fidelity
 *
 * This is Postgres (ADR 0041), so the listing below is the server's own query rather than an
 * approximation of it: the same displayed-title CASE that reads a link's title through its target,
 * the same `ilike … escape`, the same keyset comparison on `(sorted value, id)` with the id as the
 * tie-break in the same direction, the same `limit + 1` to decide whether there is a next page. A
 * cursor is a container id on both sides and means the same thing.
 *
 * One thing is deliberately not reproduced. The server drops a link that matched only because of a
 * title its reader may not see (`matchedWithinReach`); here a link's target is either in the copy or
 * it is not, and a target that is not in the copy contributes an empty string to the order exactly as
 * an unreadable one does on the server. There is nothing to leak to a reader who is the only reader.
 */

/** The columns {@link rowToContainer} needs. `select *` gives them all; this names them for the type. */
interface ContainerRow {
    id: string;
    parent_id: string | null;
    type: string;
    plugin_id: string;
    title: string;
    icon: string | null;
    color: string | null;
    owner_id: string | null;
    sort_key: string;
    config: string | null;
    link_to: string | null;
    has_children: boolean;
    /** {@link liveHasChildren}, on every read that hands a DTO back. */
    live_has_children?: boolean;
    permission: string | null;
    created_at: Date | string;
    updated_at: Date | string;
    /** The source's own dates, where this container is mirrored from another system (ADR 0184). */
    source_created_at: Date | string | null;
    source_updated_at: Date | string | null;
    deleted_at: Date | string | null;
    /** The row's place on the instance's clock (`bigint`), null where it was never sent one. */
    rev?: string | number | null;
}

/** How a listing may be ordered, as `childrenQuerySchema` defines it. */
export type ChildrenSort = "tree" | "title" | "updated" | "created";

export interface ChildrenOptions {
    after?: string | undefined;
    limit: number;
    includeDeleted: boolean;
    query?: string | undefined;
    sort?: ChildrenSort | undefined;
    dir?: "asc" | "desc" | undefined;
    type?: string | undefined;
}

/**
 * A link's title is its target's, and so is its place in a title ordering.
 *
 * Written once and used by both the filter and the order, as on the server, because a listing that
 * filtered on the displayed title and ordered by the stored one would page incoherently.
 */
const displayedTitle = `(case
    when c.link_to is null then c.title
    else coalesce((select target.title from container target where target.id = c.link_to), '')
end)`;

/**
 * **The collation is load-bearing, and the default one is wrong.**
 *
 * The platform's database is `en_US.utf8` under ICU, which sorts the way a person reading a list
 * expects: case and punctuation are tie-breaks, not the first thing compared. PGlite comes up in `C`
 * — byte order — so `Bread, Cider, apricot` rather than `apricot, Bread, Cider`, and a title-sorted
 * folder would be in a visibly different order offline. It is not a rounding error: it moves every
 * lower-case title below every upper-case one.
 *
 * `unicode` is the one that agrees. Measured against the platform's own Postgres over titles chosen
 * to separate the candidates — mixed case, a leading underscore, digits, a space inside a word and an
 * accent — `unicode` and `und-x-icu` reproduce its order exactly and `C`, `pg_unicode_fast` and, of
 * all things, `en_US` do not. PGlite's `en_US` is not ICU's; it behaves like `C`, which makes it the
 * one that would have looked right in a review and been wrong on the screen.
 *
 * Stated once, here, because it has to hold in **two** places at once: the `order by` and the keyset
 * comparison that pages it. A boundary compared under one collation and an ordering applied under
 * another is a listing that skips and repeats rows at every page edge, which is why the collation is
 * inside the expression rather than appended to the clause.
 *
 * `ilike` needs none of it — checked, and the platform's ctype and PGlite's fold `é`/`É` alike.
 *
 * ### It is right for German too, which is not a coincidence but is worth having checked
 *
 * The content here is mostly English with some German, and `unicode` reproduces the platform's order
 * for both — verified against the running instance over umlauts, eszett and the `ue`/`ü` cases that
 * separate the two conventions. What that order **is**, is German dictionary order (DIN 5007-1): `ä`
 * sorts with `a`, `ö` with `o`, `ü` with `u`, and `ß` with `ss`, each as a tie-break rather than as a
 * separate letter — so `Apfel, Äpfel`, `Bar, Bär, Berlin`, `Strasse, Straße`, `Uber, über`.
 *
 * Asking for a German locale would change nothing: ICU `de` and `en` produce an identical order for
 * this content, because the umlaut rule is in the root collation. The one German convention that
 * *does* differ is the **phonebook** order (`de-DE-u-co-phonebk`), which sorts `ä` as `ae` and so puts
 * `Müller` before `Muller`. That is a convention for directories of names, it is wrong for a tree of
 * documents, and the platform's database has no such collation anyway.
 *
 * The wrong collations are wrong in a way nobody could miss once it is on screen, which is worth
 * saying because they are the default: under `C`, every umlaut title lands in a clump at the very
 * end, after `_draft` and `apfel` — `Bär` after `Berlin`, `Öl` and `über` at the bottom of the folder.
 *
 * ### What is deliberately *not* done: numeric ordering
 *
 * `Chapter 1, Chapter 10, Chapter 2` is what this gives, and a file manager would say
 * `Chapter 1, Chapter 2, Chapter 10`. ICU can do it — a collation with `-u-kn-true` — and **the
 * platform's Postgres honours it. PGlite does not.** It accepts `create collation … locale =
 * 'en-u-kn-true'`, records the provider as ICU, and then sorts as though the keyword were not there;
 * its build carries three ICU collations and evidently not the keyword machinery.
 *
 * So adopting it would mean a folder that sorts one way online and another way offline, which is the
 * exact class of divergence this file exists to remove. Recorded rather than adopted, and the day
 * PGlite gains it, both sides move together or neither does.
 */
const titleCollation = 'collate "unicode"';

function sortExpression(sort: ChildrenSort): string {
    switch (sort) {
        case "title":
            return `(${displayedTitle} ${titleCollation})`;
        // The shown dates, exactly as the server orders them (ADR 0184): a folder of mirrored
        // messages is ordered by when they were said, online and off.
        case "updated":
            return "coalesce(c.source_updated_at, c.source_created_at, c.updated_at)";
        case "created":
            return "coalesce(c.source_created_at, c.created_at)";
        case "tree":
            return "c.sort_key";
    }
}

/** Postgres `ilike` wildcards, escaped, exactly as `filterMatches` escapes them server-side. */
function likePattern(query: string): string {
    return `%${query.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
}

/**
 * The conditions and bind parameters of one page of a parent's children, in bind order: the parent
 * as `$1`, the type when one is asked for, the cursor and the limit (one more than the page, to tell
 * whether another follows). `order` and `comparison` are the sort's expression and its `>` or `<`.
 */
function pageConditions(
    parentId: string,
    options: ChildrenOptions,
    order: string,
    comparison: string
): { conditions: string[]; params: unknown[]; cursorParam: string; limitParam: string } {
    const conditions = ["c.parent_id = $1", "c.complete", "c.deleted_at is null"];
    const params: unknown[] = [parentId];
    if (options.type) {
        params.push(options.type);
        conditions.push(`c.type = $${params.length}`);
    }
    // The cursor's own value under this order, so that a page boundary means what the ORDER BY
    // means. Resolved in the query rather than in a round trip of its own; the cursor is known to
    // be a child of this parent by now, so the left join always finds it when one was given.
    params.push(options.after ?? null);
    const cursorParam = `$${params.length}`;
    params.push(options.limit + 1);
    const limitParam = `$${params.length}`;
    conditions.push(`(cursor_row.id is null or (${order}, c.id) ${comparison} (cursor_row.at, cursor_row.id))`);
    return { conditions, params, cursorParam, limitParam };
}

/**
 * The listing filter, as the server writes it (`filterMatches`, the server's
 * containers/service/listing.ts): a page of the rows the trigram index on `filter_text` answers, and a
 * page of the title matches among the rows it leaves out, ordered together. One predicate with an
 * `or` would read the whole folder. Answers a `matched` CTE to append after `cursor_row`, and the
 * `from` clause that drives the page from it.
 *
 * **A materialized CTE the page is joined from** — not `c.id in (…)`, which is what this was. Nothing
 * runs ANALYZE on this database, so the planner believes a folder holds one row and took the `in` as a
 * nested-loop semi join that ran both halves again **for every row of the folder**: quadratic in its
 * size. Measured 2026-11-24 on 3,000 mail threads: 7.4 s and 14.6 M buffer hits for a needle matching
 * a hundred of them, on the one connection every read of every window waits behind — a mail search
 * that froze the whole desktop app while leaving it responsive. Materialized, each half runs once and
 * the page is at most two pages of key lookups.
 */
function filterMatches(page: {
    conditions: string[];
    order: string;
    direction: string;
    limitParam: string;
    pattern: string;
}): { cte: string; from: string } {
    const { conditions, order, direction, limitParam, pattern } = page;
    const half = (match: string) =>
        `(select c.id from container c left join cursor_row on true
           where ${[...conditions, match].join(" and ")}
           order by ${order} ${direction}, c.id ${direction}
           limit ${limitParam})`;
    return {
        cte: `, matched as materialized (
            ${half(`c.filter_text ilike ${pattern} escape '\\'`)}
            union all
            ${half(`c.filter_text is null and ${displayedTitle} ilike ${pattern} escape '\\'`)}
        )`,
        from: "matched m join container c on c.id = m.id left join cursor_row on true"
    };
}

/**
 * `hasChildren`, read off the rows rather than out of the column (ADR 0103).
 *
 * The column is what the server said when it last sent the row, and the server does not re-send a
 * parent when a child is made or removed under it — so a folder that gained its first page kept
 * `false` and drew no expander, and one that lost its last kept `true`. The rows are right here.
 *
 * A level held in full (`listed`) is answered from its children alone. One that is not may have
 * children this machine has never seen, so the column still counts; what the rows can add is a child
 * that has arrived since, and what they cannot do is take away one nobody told this machine about.
 */
/*
 * A scalar probe with `limit 1`, not `exists` (2026-11-21). Postgres may plan an `exists` under an
 * `or` as a hashed subplan, which reads **every row of the copy** to build its hash — for a page of
 * fifty, on every listing and every batch. The phone's fourth export had a chat room's listings at
 * 0.5–0.6 s each; a PGlite bench of the same query read 11,208 pages for a newest-fifty page, 116 with
 * this form and `container_parent_sort_idx`. A subquery with a `limit` is never hashed: it is one
 * probe of `container_parent_idx` per row returned.
 */
const liveHasChildren = `(coalesce((
        select true from container child
         where child.parent_id = c.id and child.deleted_at is null and child.complete
         limit 1
    ), false) or (not c.listed and c.has_children)) as live_has_children`;

function asIso(value: Date | string): string {
    return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

/**
 * Each type's `filterFields`, out of the type listing this machine holds — the same
 * `/api/container-types` the shell draws its menus from. Nothing held, or nothing readable, is a
 * filter on the title alone, which is what it was before the field existed.
 */
export function filterFieldsIn(held: { body: Buffer } | undefined): Record<string, string[]> {
    if (!held) {
        return {};
    }
    try {
        const types = JSON.parse(held.body.toString("utf8")) as { type: string; filterFields?: string[] }[];
        const fields: Record<string, string[]> = {};
        for (const type of types) {
            if (Array.isArray(type.filterFields) && type.filterFields.length > 0) {
                fields[type.type] = type.filterFields;
            }
        }
        return fields;
    } catch {
        return {};
    }
}

/**
 * Container reads answered from the copy's rows (ADR 0135): a container, a level, a batch, a
 * text, a blob — each the way the server would answer it, or undefined.
 */
export class ContainerModel {
    constructor(
        private readonly db: LocalDatabase,
        /** Which config fields each type's listing filter matches besides the title (`filterFields`). */
        private readonly filterFields: () => Record<string, string[]> = () => ({})
    ) {}

    /** The field map last written to `container_filter_field`, so an unchanged one costs nothing. */
    private filterFieldsWritten: string | undefined;

    /** The sync under way, which every listing asking meanwhile waits on rather than starting its own. */
    private filterFieldsSyncing: { key: string; done: Promise<void> } | undefined;

    /**
     * Brings `container_filter_field` in step with the held type listing, before the first filtered
     * listing that needs it — see {@link writeFilterFields}.
     *
     * **One at a time.** The recompute is a bulk update over every row of the changed types, and the
     * written key is only set once it ends: each keystroke of a search typed while it ran used to read
     * the old fields, start the same full update again, and queue it on the copy's one connection.
     */
    private syncFilterFields(): Promise<void> {
        const wanted = this.filterFields();
        const key = JSON.stringify(wanted);
        if (key === this.filterFieldsWritten) {
            return Promise.resolve();
        }
        if (this.filterFieldsSyncing?.key !== key) {
            const done = this.writeFilterFields(wanted, key).finally(() => {
                if (this.filterFieldsSyncing?.done === done) {
                    this.filterFieldsSyncing = undefined;
                }
            });
            this.filterFieldsSyncing = { key, done };
        }
        return this.filterFieldsSyncing.done;
    }

    /**
     * Writes `container_filter_field` and recomputes the rows of every type whose fields changed — what
     * `ContainerTypeRegistry.syncFilterFields` does on the server. Setting `filter_text` to anything
     * makes the trigger compute it (`database-engine.ts`); links follow their targets.
     */
    private async writeFilterFields(wanted: Record<string, string[]>, key: string): Promise<void> {
        const held = await this.db.query<{ type: string; paths: string[] }>(
            "select type, paths from container_filter_field"
        );
        const changed = new Set<string>();
        for (const row of held) {
            if (wanted[row.type]?.join("\n") !== row.paths.join("\n")) {
                changed.add(row.type);
            }
        }
        for (const type of Object.keys(wanted)) {
            if (!held.some((row) => row.type === type)) {
                changed.add(type);
            }
        }
        if (changed.size > 0) {
            const types = [...changed];
            await this.db.query("delete from container_filter_field where type = any($1::text[])", [types]);
            for (const type of types) {
                const paths = wanted[type];
                if (paths) {
                    await this.db.query("insert into container_filter_field (type, paths) values ($1, $2::text[])", [
                        type,
                        paths
                    ]);
                }
            }
            await this.db.query(
                `update container set filter_text = null
                  where type = any($1::text[]) and link_to is null
                    and filter_text is distinct from note_filter_text(type, title, config::jsonb)`,
                [types]
            );
        }
        this.filterFieldsWritten = key;
    }

    /** One container, if this machine holds it in full. */
    async get(containerId: string): Promise<Container | undefined> {
        const [row] = await this.db.query<ContainerRow>(
            `select c.*, ${liveHasChildren} from container c where c.id = $1 and c.complete`,
            [containerId]
        );
        return row && rowToContainer(row);
    }

    /**
     * Several, for the batch read (ADR 0059).
     *
     * An id this machine does not hold is **left out**, which is what the route's own contract says
     * happens to an id the caller may not read: the answer's shape already has a place for it.
     */
    async many(ids: readonly string[]): Promise<Container[]> {
        const wanted = [...new Set(ids)];
        if (wanted.length === 0) {
            return [];
        }
        const rows = await this.db.query<ContainerRow>(
            `select c.*, ${liveHasChildren} from container c where c.id = any($1::uuid[]) and c.complete`,
            [wanted]
        );
        const byId = new Map(rows.map((row) => [row.id, rowToContainer(row)]));
        // In the order they were asked for, which is the order the caller is drawing them in.
        return wanted.flatMap((id) => {
            const found = byId.get(id);
            return found ? [found] : [];
        });
    }

    /**
     * The tops of the trees this account can see (ADR 0135, 0103).
     *
     * The last container read that was still keyed by the URL it arrived on, and the odd one out for
     * no better reason than that its URL has no query string — so the single stale body it kept
     * happened to be answerable. That is a coincidence rather than a design, and a root renamed or
     * shared while this machine was away was wrong until the next time it was online.
     *
     * Reproduces `ContainerService.roots`: the account's **home** first — `ensureUserRoot`'s answer,
     * the oldest top-level directory it owns — then every other root, owned or shared, by sort key. A
     * first copy holds every container the account can read (ADR 0103), and a shared folder *inside*
     * somebody else's tree keeps the real `parent_id` it was given — which is not null even when the
     * parent itself is unreadable and absent here. So "no parent" is exactly the set the route
     * returns, without needing to know anything about the ACL.
     *
     * It used to put *every* owned root first, which is not the server's order for an account with
     * more than one (ADR 0103). With nobody remembered there is no home to find, and the order is the
     * sort key alone.
     */
    async roots(ownerId: string | undefined): Promise<Container[]> {
        const rows = await this.db.query<ContainerRow>(
            `select c.*, ${liveHasChildren} from container c
             where c.parent_id is null and c.deleted_at is null and c.complete
             order by c.sort_key, c.id`
        );
        const home = ownerId
            ? rows
                  .filter((row) => row.owner_id === ownerId && row.type === "directory")
                  .sort(
                      (left, right) =>
                          new Date(left.created_at).getTime() - new Date(right.created_at).getTime() ||
                          (left.id < right.id ? -1 : 1)
                  )[0]
            : undefined;
        const ordered = home ? [home, ...rows.filter((row) => row !== home)] : rows;
        return ordered.map(rowToContainer);
    }

    /**
     * The level this copy holds on each of these containers, for the ones it holds in full.
     *
     * Asked before a pushed batch is written, so the batch can say which levels moved — see
     * `permission-refresh.ts`. A row held only as a mention has no level to compare and is left out.
     */
    async permissions(ids: readonly string[]): Promise<Map<string, string | null>> {
        if (ids.length === 0) {
            return new Map();
        }
        const rows = await this.db.query<{ id: string; permission: string | null }>(
            "select id, permission from container where id = any($1::uuid[]) and complete",
            [[...new Set(ids)]]
        );
        return new Map(rows.map((row) => [row.id, row.permission]));
    }

    /**
     * Every container this copy holds that this account owns, for the sweep's rarer half
     * (`access-sweep.ts`): an own row the server destroyed while this machine was not listening, before
     * the server wrote tombstones (2026-10-02), was never announced and is held for good otherwise.
     */
    async ownedBy(ownerId: string): Promise<string[]> {
        const rows = await this.db.query<{ id: string }>("select id from container where owner_id = $1 order by id", [
            ownerId
        ]);
        return rows.map((row) => row.id);
    }

    /**
     * Every container this copy holds that this account does not own, for the reconnect sweep (ADR 0103).
     *
     * Rows held only as a mention are included: a search hit on a withdrawn share is a title this
     * account may no longer read, and offline search would go on offering it. Rows this account owns
     * are left out, because nothing but a transfer of ownership — which does not exist — takes an
     * owner's own container out of what it reads. (A *deletion* can, and that is {@link ownedBy}'s.)
     */
    async notOwnedBy(ownerId: string): Promise<string[]> {
        const rows = await this.db.query<{ id: string }>(
            "select id from container where owner_id is distinct from $1 order by id",
            [ownerId]
        );
        return rows.map((row) => row.id);
    }

    /**
     * Every container this copy holds in full, for a snapshot (ADR 0045).
     *
     * `complete` is doing real work here and not only avoiding a null column: a snapshot is *pushed
     * into a fresh instance*, so a row that came from a search hit — an id, a type and a title, with
     * no parent, no config and no link target — would be restored as a container missing everything
     * that made it one. The old harvest took those; this does not, and that is a correction rather
     * than a loss.
     */
    async all(): Promise<Container[]> {
        const rows = await this.db.query<ContainerRow>(
            `select c.*, ${liveHasChildren} from container c where c.complete`
        );
        return rows.map(rowToContainer);
    }

    /**
     * True when {@link children} has to decline this listing and fall through to the server: the trash
     * was asked for, this machine has not seen the level to its end, or the cursor is not a child of it.
     */
    private async cannotList(parentId: string, options: ChildrenOptions): Promise<boolean> {
        /*
         * **The trash is not in the copy**, so a listing that asks for it cannot be answered here.
         *
         * The copy forgets a container the moment it is deleted (ADR 0103, and `main.ts` on a pushed
         * row with `deletedAt`), so `includeDeleted` over these rows is the live listing wearing a
         * flag that says it is more — a restore dialog drawn empty. Falling through says so (ADR 0103).
         */
        if (options.includeDeleted) {
            return true;
        }
        const [parent] = await this.db.query<{ listed: boolean }>("select listed from container where id = $1", [
            parentId
        ]);
        if (!parent?.listed) {
            return true;
        }
        /*
         * **A cursor from somewhere else is not a first page.** The server answers 400 for one that is
         * not a child of this parent; this used to ignore it and start again from the top, so a pager
         * that handed back a stale cursor got page one again and drew every row twice (ADR 0103). Not
         * a 400 here either — falling through is the model's only way to decline.
         */
        if (options.after) {
            const [cursor] = await this.db.query<{ found: boolean }>(
                "select true as found from container where id = $1 and parent_id = $2 and complete",
                [options.after, parentId]
            );
            if (!cursor) {
                return true;
            }
        }
        return false;
    }

    /**
     * A page of a container's children, re-paged from rows.
     *
     * `undefined` — not an empty page — when this machine has not seen the level to its end. The
     * difference is the whole reason `listed` exists: a folder holding two hundred of five hundred
     * children would otherwise answer as a folder holding two hundred children, with a `nextCursor`
     * of null because the table ran out rather than because the folder did. "The copy does not have
     * this yet" is a sentence somebody can act on; a listing that is quietly short is not.
     */
    async children(
        parentId: string,
        options: ChildrenOptions
    ): Promise<{ items: Container[]; nextCursor: string | null } | undefined> {
        if (await this.cannotList(parentId, options)) {
            return undefined;
        }
        const sort = options.sort ?? "tree";
        const ascending = (options.dir ?? "asc") === "asc";
        const order = sortExpression(sort);
        const direction = ascending ? "asc" : "desc";
        const comparison = ascending ? ">" : "<";

        const { conditions, params, cursorParam, limitParam } = pageConditions(parentId, options, order, comparison);

        let filter = { cte: "", from: "container c left join cursor_row on true" };
        if (options.query) {
            await this.syncFilterFields();
            params.push(likePattern(options.query));
            filter = filterMatches({ conditions, order, direction, limitParam, pattern: `$${params.length}` });
        }

        const rows = await this.db.query<ContainerRow>(
            `with cursor_row as (
                 select c.id as id, ${order} as at
                   from container c
                  where c.id = ${cursorParam}::uuid and c.parent_id = $1
             )${filter.cte}
             select c.*, ${liveHasChildren}
               from ${filter.from}
              where ${conditions.join(" and ")}
              order by ${order} ${direction}, c.id ${direction}
              limit ${limitParam}`,
            params
        );

        const page = rows.slice(0, options.limit);
        return {
            items: page.map(rowToContainer),
            nextCursor: rows.length > options.limit ? (page[page.length - 1]?.id ?? null) : null
        };
    }

    /**
     * The platform's text projection for a container (ADR 0036).
     *
     * Stored rather than derived. A document's text is in the CRDT this peer holds, but a mail's, a
     * calendar's and a chat's are composed by the plugin that owns the type — server-side, under a
     * character budget — and nothing on this machine can produce one.
     */
    async text(containerId: string): Promise<ContainerText | undefined> {
        const [row] = await this.db.query<{ text: string; source: string; truncated: boolean }>(
            "select text, source, truncated from container_text where container_id = $1",
            [containerId]
        );
        return row && { text: row.text, source: row.source as ContainerText["source"], truncated: row.truncated };
    }

    /**
     * One blob's row, as `GET /api/blobs/:id` answers it.
     *
     * **The file's bytes were never the hard part.** The push copies them and the walk covers for
     * it, so a machine set to "Everything" holds the PDF — and could not open it, because the
     * viewer asks for this row first (it carries the safety flag) and nothing on this side could
     * answer. Classified `copy`, it was a URL no walk ever fetched: the guaranteed 503 that
     * `store/offline.ts` warns about in its own comments and that `blobSource` and the batch reads
     * were each rescued from in turn. This one was left behind.
     *
     * The answer is a row this machine already has. `container_blob.body` is the listing's own
     * entry for the blob — the same `blobSchema` object the route replies with — so this is a
     * `select`, not a second copy of the same fact under another key.
     *
     * Scoped by container, as the platform's guard is: a blob is reachable only *through* a
     * container that references it, which is what stops naming an id being a way to read somebody
     * else's file. Without one, any container this machine holds that lists the blob will do —
     * the reader has already been shown to hold it.
     */
    async blob(blobId: string, containerId?: string): Promise<unknown | undefined> {
        const [row] = containerId
            ? await this.db.query<{ body: string }>(
                  "select body from container_blob where blob_id = $1 and container_id = $2",
                  [blobId, containerId]
              )
            : await this.db.query<{ body: string }>("select body from container_blob where blob_id = $1 limit 1", [
                  blobId
              ]);
        return row && (JSON.parse(row.body) as unknown);
    }

    /**
     * Which blobs a container references, in the order the server listed them.
     *
     * `undefined` for a container whose listing this machine has never seen, because an empty array
     * is an answer — most containers reference nothing — and asserting it about a container nobody
     * asked for would draw a mail as one with its attachments removed.
     *
     * "Seen" is `container_blob_listed`, and not whether the container's row is here. It used to be
     * the row, and the row arrives in every copy mode while a pushed listing is kept only under
     * "Everything" — so under "What you have opened" every container answered `[]`, the exact
     * assertion this comment forbids (ADR 0103). A copy made before the table existed has no marks
     * yet; those fall through to the response cache, which holds the same listing.
     */
    async blobs(containerId: string): Promise<unknown[] | undefined> {
        const [known] = await this.db.query<{ any: boolean }>(
            "select true as any from container_blob_listed where container_id = $1",
            [containerId]
        );
        if (!known) {
            return undefined;
        }
        const rows = await this.db.query<{ body: string }>(
            "select body from container_blob where container_id = $1 order by position",
            [containerId]
        );
        return rows.map((row) => JSON.parse(row.body) as unknown);
    }

    /**
     * Every blob this machine has been *told about*, so the file push can work out what it still
     * lacks (ADR 0103).
     *
     * The queue of wanted files lives in memory and dies with the process, and the server only
     * re-announces the listings of containers that have **changed** — so after a launch, or after a
     * copy that was interrupted, nothing would ever mention the file that never arrived. This is what
     * re-derives it: the listings are already on disk, the store knows what it holds, and the
     * difference is the work left.
     *
     * Paged rather than read whole. A large account is tens of thousands of these, the caller only
     * has room for a few thousand at a time, and `(container_id, blob_id)` is the primary key so the
     * keyset is one the index already orders by.
     */
    async listedBlobs(
        after: { containerId: string; blobId: string } | undefined,
        limit: number
    ): Promise<{ containerId: string; blobId: string }[]> {
        const rows = await this.db.query<{ container_id: string; blob_id: string }>(
            after
                ? `select container_id, blob_id from container_blob
                   where (container_id, blob_id) > ($1, $2)
                   order by container_id, blob_id limit $3`
                : `select container_id, blob_id from container_blob
                   order by container_id, blob_id limit $1`,
            after ? [after.containerId, after.blobId, limit] : [limit]
        );
        return rows.map((row) => ({ containerId: row.container_id, blobId: row.blob_id }));
    }
}

/** A row as the platform's DTO. See `database.ts` on why `config` is text and comes back parsed. */
function rowToContainer(row: ContainerRow): Container {
    return {
        id: row.id,
        type: row.type,
        pluginId: row.plugin_id,
        parentId: row.parent_id,
        sortKey: row.sort_key,
        title: row.title,
        icon: row.icon,
        color: row.color as Container["color"],
        ownerId: row.owner_id ?? "",
        config: row.config === null ? null : (JSON.parse(row.config) as Record<string, unknown>),
        linkTo: row.link_to,
        hasChildren: row.live_has_children ?? row.has_children,
        permission: (row.permission ?? "view") as Container["permission"],
        createdAt: asIso(row.created_at),
        updatedAt: asIso(row.updated_at),
        sourceCreatedAt: row.source_created_at === null ? null : asIso(row.source_created_at),
        sourceUpdatedAt: row.source_updated_at === null ? null : asIso(row.source_updated_at),
        deletedAt: row.deleted_at === null ? null : asIso(row.deleted_at),
        // So a window can tell this answer from an older one too (`containerSchema.rev`).
        ...(row.rev !== null && row.rev !== undefined && { rev: Number(row.rev) })
    };
}
