import type { ChildrenSort } from "@note/protocol";
import { and, eq, inArray, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import type { Actor } from "../../auth/principal.js";
import type { Database } from "../../db/index.js";
import { containers, type ContainerRow } from "../../db/schema.js";
import { badRequest } from "../../http/errors.js";
import type { AclService } from "../acl.js";
import type { ContainerService } from "../service.js";

/**
 * One page of a container's children as SQL: the order a listing is sorted by, the keyset cursor
 * under that order, and the filter box — with the one ACL step a filter needs after the page is read.
 *
 * A module of its own because it is the one part of `ContainerService` that builds queries rather
 * than running a rule: every expression here has to agree with every other one (the order with the
 * cursor, the filter with the title on the screen), and they are easier to keep agreeing side by side.
 */

/** The options of one page of `ContainerService.children`. */
type ChildrenOptions = Parameters<ContainerService["children"]>[2];

/**
 * A listing filter on the title a reader actually **sees**.
 *
 * A `link` stores no title of its own and shows its target's (§2.3, and `ContainerRow` in the shell
 * resolves it exactly this way round: the target's, always, never the empty string underneath). A
 * folder of links is not a corner case here — a wiki category is nothing but links — so a filter on
 * `container.title` alone would answer "no matches" for every row on the screen.
 *
 * The subquery is correlated on a column with its own partial index (`container_link_target_idx`),
 * and runs only for rows that got this far: the parent is already fixed by the keyset conditions
 * beside this one, so the scan is over one level rather than the table.
 *
 * `%` and `_` are escaped, because a search box is a text field and somebody typing `100%` means the
 * three characters rather than "anything at all".
 *
 * With a {@link LinkReach}, a link reads through only to a target that reader may read, and shows
 * its own stored title otherwise — which is all they could be shown anyway (see `sortExpression`).
 */
function displayedTitle(reach?: LinkReach): SQL {
    const targetTitle = sql`coalesce((select target.title from ${containers} as target where target.id = ${containers.linkTargetId}), '')`;
    if (reach === undefined) {
        return sql`(case when ${containers.linkTargetId} is null then ${containers.title} else ${targetTitle} end)`;
    }
    if (reach.size === 0) {
        return sql`${containers.title}`;
    }
    return sql`(case
        when ${containers.linkTargetId} is null then ${containers.title}
        when ${inArray(containers.linkTargetId, [...reach])} then ${targetTitle}
        else ${containers.title}
    end)`;
}

/**
 * The link targets in one folder that this reader may read — what a title ordering may read
 * through ({@link sortExpression}). `undefined` for a service, which is not filtered (ADR 0010).
 */
export type LinkReach = ReadonlySet<string> | undefined;

/** {@link LinkReach} for `actor` listing the children of `parentId`. */
export async function linkReach(db: Database, acl: AclService, actor: Actor, parentId: string): Promise<LinkReach> {
    if (typeof actor !== "string") {
        return undefined;
    }
    const links = await db
        .select({ target: containers.linkTargetId })
        .from(containers)
        .where(and(eq(containers.parentId, parentId), isNotNull(containers.linkTargetId)));
    const targets = [...new Set(links.map((link) => link.target!))];
    return targets.length === 0 ? new Set() : acl.filterReadable(actor, targets);
}

/** The `ilike` pattern for a filter box's text: `%` and `_` are characters somebody typed. */
function likePattern(query: string): string {
    return `%${query.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
}

/**
 * The expression a listing is ordered by, per {@link ChildrenSort}.
 *
 * `tree` is the fractional index, which is what every listing was ordered by before there was a
 * choice — and it is the only one of the four that is a *decision somebody made* rather than a fact
 * about the row.
 *
 * **`title` reads through a link, exactly as the filter above does**, because a wiki category is
 * nothing but links and ordering four hundred of them by the empty string they each store is not an
 * ordering. **But only through a target this reader may read** (`reach`, from {@link linkReach}).
 * A link whose target they may not see used to take its place in the order by that target's title,
 * and its position was a statement about a title nobody granted them — one that somebody able to
 * add siblings to a shared folder could sharpen letter by letter. `matchedWithinReach` undoes the
 * filter's version of this by dropping the row after the ACL has answered; an ordering has no such
 * move, because the row is legitimately in the listing and only its index would leak, so the
 * ordering never reads that title at all: such a link sorts by the title it holds.
 */
export function sortExpression(sort: ChildrenSort, reach?: LinkReach): SQL {
    switch (sort) {
        case "title":
            return displayedTitle(reach);
        case "updated":
            return shownUpdatedSql();
        case "created":
            return shownCreatedSql();
        case "tree":
            return sql`${containers.sortKey}`;
    }
}

/**
 * The two date orderings, as the reader means them (ADR 0184).
 *
 * `coalesce` in the `order by` rather than a column, because these are the only two queries in the
 * server that ask a container for a date and neither has ever had an index to lose: a level is paged
 * under `container_parent_sort_idx` and then ordered within the parent. The search index, where the
 * same dates carry every filter in the instance, stores them resolved instead.
 *
 * {@link shownCursorValue} has to agree with this exactly — a keyset cursor compared against a
 * different expression from the one the page was ordered by is a page boundary that skips rows.
 */
function shownUpdatedSql(): SQL {
    return sql`coalesce(${containers.sourceUpdatedAt}, ${containers.sourceCreatedAt}, ${containers.updatedAt})`;
}

function shownCreatedSql(): SQL {
    return sql`coalesce(${containers.sourceCreatedAt}, ${containers.createdAt})`;
}

/** The same two expressions evaluated in TypeScript, for the row the cursor names. */
function shownCursorValue(row: ContainerRow, sort: "updated" | "created"): string {
    const shown =
        sort === "updated"
            ? (row.sourceUpdatedAt ?? row.sourceCreatedAt ?? row.updatedAt)
            : (row.sourceCreatedAt ?? row.createdAt);
    return shown.toISOString();
}

/**
 * The WHERE of one page of `ContainerService.children`: the parent, the trash, the keyset cursor under this
 * order, the type and the filter, in that order.
 */
export async function childConditions(
    db: Database,
    parentId: string,
    options: ChildrenOptions,
    sort: ChildrenSort,
    order: SQL,
    ascending: boolean,
    reach?: LinkReach
): Promise<SQL[]> {
    const cursor = options.after ? await cursorRow(db, parentId, options.after) : undefined;
    const conditions = [eq(containers.parentId, parentId)];
    if (!options.includeDeleted) {
        conditions.push(isNull(containers.deletedAt));
    }
    if (cursor) {
        // The cursor's *own* value under this order, so that a page boundary means the same thing
        // the ORDER BY does. Resolved in TypeScript rather than as a correlated subquery because
        // the row is already in hand — only a link's displayed title needs a second lookup.
        const at = await cursorValue(db, cursor, sort, reach);
        conditions.push(
            ascending
                ? sql`(${order}, ${containers.id}) > (${at}, ${cursor.id})`
                : sql`(${order}, ${containers.id}) < (${at}, ${cursor.id})`
        );
    }
    if (options.type) {
        conditions.push(eq(containers.type, options.type));
    }
    if (options.query) {
        conditions.push(filterMatches(options.query, conditions, order, ascending, options.limit + 1));
    }
    return conditions;
}

/**
 * Drops a link that matched only because of a title its reader may not see.
 *
 * {@link filterMatches} deliberately reaches through a link to the container it points at, because
 * that is the title on the screen and a folder of links — a wiki category is nothing else — would
 * otherwise match nothing at all. Reaching through it in SQL means reaching past the guard, and a
 * filter that can be typed at repeatedly is an oracle: ask for "acquisition", "acquisitions",
 * "acquisition of" and a row that appears and disappears has told you a word from a title nobody
 * granted you.
 *
 * So the reach is undone here, where the ACL has already answered for the page. A link whose own
 * title matches is kept on its own merit; one that matched through its target is kept only if the
 * reader can reach the target. The listing is shorter than the page it came from either way,
 * which is already true of every row the ACL removed above, and the cursor is unaffected because
 * it is taken from the SQL page rather than from what survives this.
 *
 * A **service** is not filtered: its authority is its type list rather than a tree walk (ADR 0010),
 * and `resolveServiceChildren` has already applied it to these rows.
 */
export async function matchedWithinReach(
    acl: AclService,
    actor: Actor,
    rows: ContainerRow[],
    query: string
): Promise<ContainerRow[]> {
    if (typeof actor !== "string") {
        return rows;
    }
    const needle = query.toLowerCase();
    const throughTarget = rows.filter((row) => row.linkTargetId !== null && !row.title.toLowerCase().includes(needle));
    if (throughTarget.length === 0) {
        return rows;
    }
    const reachable = await acl.filterReadable(
        actor,
        throughTarget.map((row) => row.linkTargetId!)
    );
    return rows.filter(
        (row) =>
            row.linkTargetId === null || row.title.toLowerCase().includes(needle) || reachable.has(row.linkTargetId)
    );
}

/**
 * Where the cursor row sits in this order, as a term the keyset comparison can hold.
 *
 * SQL rather than a bare value, and the two timestamps carry a `::timestamptz` of their own. A
 * row constructor gives the driver no column to infer a parameter's type from, so a `Date` handed
 * to it went out as an untyped bind and the connection refused it — `ERR_INVALID_ARG_TYPE`, at
 * the socket, with a query that reads perfectly. The cast is what says which of the two it is.
 */
async function cursorValue(db: Database, row: ContainerRow, sort: ChildrenSort, reach: LinkReach): Promise<SQL> {
    switch (sort) {
        case "title":
            return sql`${await shownTitle(db, row, reach)}`;
        case "updated":
            return sql`${shownCursorValue(row, "updated")}::timestamptz`;
        case "created":
            return sql`${shownCursorValue(row, "created")}::timestamptz`;
        case "tree":
            return sql`${row.sortKey}`;
    }
}

/**
 * A listing's filter: what the row's type declared in `filter_text` — the title and the fields the
 * manifest names (a mail's sender and recipients) — or, for a row with none, the title a reader
 * sees, which for a link is its target's (§2.3).
 *
 * **Two halves of a `union`, each limited to a page, and that is the whole of the speed.** The
 * first is answered by the trigram index on `filter_text` (`container_filter_text_trgm_idx`): a
 * "contains" match cannot use any other kind, and without one a filter reads every row of the
 * folder — 89 ms for a folder of 50,000 mails measured against 17 ms with it, on 400,000 rows. The
 * second is the old title match, over the rows the index leaves out. Written as one predicate
 * with an `or`, the planner can use no index for either half and scans the folder; written as a
 * `union` without the inner limits, a common word fetches every match twice (96 ms against 47).
 *
 * The halves carry the listing's own conditions — parent, cursor, type — and order, so each is a
 * page of the answer, and the outer query orders the two pages together. Inside them `container`
 * is the inner table, which is what makes `conditions` and `order` mean the same thing there.
 */
function filterMatches(query: string, conditions: SQL[], order: SQL, ascending: boolean, limit: number): SQL {
    const pattern = likePattern(query);
    const direction = ascending ? sql`asc` : sql`desc`;
    const half = (match: SQL): SQL =>
        sql`(select ${containers.id} from ${containers} where ${and(...conditions, match)}
             order by ${order} ${direction}, ${containers.id} ${direction} limit ${limit})`;
    return sql`${containers.id} in (
        ${half(sql`${containers.filterText} ilike ${pattern} escape '\\'`)}
        union all
        ${half(sql`${containers.filterText} is null and ${displayedTitle()} ilike ${pattern} escape '\\'`)}
    )`;
}

/**
 * A row's title as a listing orders it: a link's is its target's (§2.3) when the reader may read the
 * target, its own otherwise. Has to agree with {@link displayedTitle} exactly, or a page boundary
 * skips rows.
 */
async function shownTitle(db: Database, row: ContainerRow, reach: LinkReach): Promise<string> {
    if (row.linkTargetId === null || (reach !== undefined && !reach.has(row.linkTargetId))) {
        return row.title;
    }
    const [target] = await db
        .select({ title: containers.title })
        .from(containers)
        .where(eq(containers.id, row.linkTargetId))
        .limit(1);
    return target?.title ?? "";
}

/** The keyset cursor, which must be a child of the page being listed. See `ContainerService.children`. */
async function cursorRow(db: Database, parentId: string, cursorId: string): Promise<ContainerRow> {
    const [row] = await db
        .select()
        .from(containers)
        .where(and(eq(containers.id, cursorId), eq(containers.parentId, parentId)))
        .limit(1);
    if (!row) {
        throw badRequest("That cursor does not belong to this listing");
    }
    return row;
}
