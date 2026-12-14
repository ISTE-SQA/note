import type { Changes, FirstCopy } from "@note/protocol";
import { sql, type SQL } from "drizzle-orm";
import type { Database } from "../db/index.js";

/** What both a `Database` and a transaction handed to `db.transaction` can do. */
type Executor = Pick<Database, "execute">;

import {
    aclGrants,
    containerRemovals,
    containers,
    crdtSnapshots,
    crdtUpdates,
    type ContainerRow
} from "../db/schema.js";
import { maxTreeDepth, type AclService } from "./acl.js";
import { childCounts, toDto } from "./service/dto.js";

/**
 * What has changed on this instance since a watermark (ADR 0103).
 *
 * ### The clock
 *
 * One sequence, `note_change_seq`, drawn on by `container.rev` (through a trigger, so no write can
 * forget it), by `crdt_update.seq` and by `container_removal.rev`. So a single number orders every
 * change the platform makes to a container, to a document, or by destroying one, and a reader that
 * remembers one number can ask one question.
 *
 * That number is what the desktop copy was missing. Its walk re-asked the server for **every**
 * container's document on every pass — measured on the development instance: 54,812 live containers,
 * of which 563 have a document at all, so about 80,000 requests to find 563 things, each one answered
 * by loading a Loro document out of Postgres and exporting a snapshot. The copy already knew what it
 * held; it had no way to say so.
 *
 * ### Removals, which used to be the hole
 *
 * ADR 0103 shipped with a hole it named out loud: **a feed over a table cannot report a row that is
 * not in it.** Soft deletes were fine — the row is still there with `deleted_at` set — but a hard
 * delete could only be discovered by enumerating what was left, so the copy walked the whole instance
 * once a day. That is O(n) for ever, on a platform whose premise is that most containers are kept
 * indefinitely and never touched again: tens of thousands of rows re-listed daily to notice the two
 * that went.
 *
 * `container_removal` closes it. Every hard delete of a container writes a tombstone per id on the
 * same clock, from a trigger in the deleting transaction — a purge, a section whose heading was
 * removed, a link taken by the cascade alike (`drizzle/0011_every_hard_delete_leaves_a_tombstone.sql`). So this answer carries what changed **and** what went, and nothing has to be
 * rediscovered by enumeration. ADR 0103 has the reasoning and the two things it deliberately does not
 * cover.
 *
 * **Removals are not ACL-filtered, and cannot be.** The row is gone; there is nothing left to check a
 * permission against. What is disclosed is an opaque id and the fact that it was destroyed — no
 * title, type, parent or content — to an account that is already told the instance's change *volume*
 * by the watermark it is handed. A reader acts only on ids it holds and ignores the rest. Scoping
 * these by owner or by root was considered and rejected in ADR 0103: it costs bytes in a table kept
 * for ever, and it reopens the hole for anything that was shared.
 *
 * ### A sequence has gaps, and gaps can commit out of order
 *
 * A transaction can take `rev = 100` and commit *after* one that took 101, so a reader that stores
 * 101 would never see 100. While there was a nightly full pass this was an accepted, self-healing
 * imprecision. Without one it would be permanent — and for a removal, permanent means a copy keeps a
 * container that no longer exists, for ever, with nothing that would ever mention it again.
 *
 * So every answer is bounded by a **ceiling** ({@link ChangeFeed.now}): the highest number below
 * which nothing can still be in flight. It is read off time rather than off numbers, because a
 * transaction in flight is visible to another session only as a time — when it began:
 *
 * - `nextval` takes a `RowExclusiveLock` on the sequence and keeps it to the end of the transaction,
 *   so `pg_locks` names every transaction that has drawn a number and not yet finished, and
 *   `pg_stat_activity` says when each began. Every number such a transaction holds was drawn after
 *   that start.
 * - The sequence hands numbers out in time order (it is not cached, `CACHE 1`), and every row's time is
 *   taken as its number is drawn (`clock_timestamp()` beside `nextval`, since migration 0014). So a
 *   committed row written before the oldest such start has a lower number than anything still in
 *   flight, and the highest of those rows is a number a reader may store.
 *
 * Until 2026-12-14 the bound was age alone: anything older than `CHANGE_SETTLE_SECONDS` counted as
 * settled, so a transaction that drew a number and stayed open past the window was stepped over —
 * for good — by a reader that resumed above a later number that had committed. The window is still
 * applied, as a lag every position keeps behind the present (a bus gap of unknown length is covered by
 * it, `ws/bus.ts`), but it is no longer what makes the answer safe. It is why `container_removal`
 * carries a `created_at` at all.
 */
/**
 * How long a copy's readable set is kept between its pages, and how many ids may be held at once.
 *
 * The set is derived per **copy**, not per page, and this is what makes that possible without a
 * session: a page arrives, finds the set its predecessor left, and slices it. Five minutes is far
 * longer than the gap between two pages of a copy that is making progress and far shorter than
 * anything a stale set could survive into — and a miss costs correctness nothing, only the descent
 * again.
 *
 * The cap is the real bound. A uuid string is about eighty bytes in the heap, so a million ids is
 * some eighty megabytes, and without a ceiling a handful of very large accounts copying at once
 * would be a memory leak with a five-minute fuse. Past it the least recently used sets are dropped,
 * and those copies simply pay per page again.
 */
const copySetTtlMs = 5 * 60_000;
const copySetIdCap = 1_000_000;

/** A candidate document change: the first update past the watermark for one document. */
interface DocCandidate extends Record<string, unknown> {
    container_id: string;
    doc_kind: string;
    seq: string;
}

/** A candidate removal: a container deleted outright past the watermark. */
interface GoneCandidate extends Record<string, unknown> {
    container_id: string;
    rev: string;
}

/**
 * Cuts the three candidate pages at one frontier — the lowest point any truncated side reached — and
 * works out the watermark the answer reaches. Every candidate is already at or below `ceiling`, the
 * number nothing in flight can be under ({@link ChangeFeed.now}).
 */
function framePage(
    watermark: number,
    ceiling: number,
    limit: number,
    rowCandidates: ContainerColumns[],
    docCandidates: DocCandidate[],
    goneCandidates: GoneCandidate[]
): {
    rows: ContainerColumns[];
    documents: DocCandidate[];
    removed: GoneCandidate[];
    scanned: number;
    complete: boolean;
} {
    const rowsTruncated = rowCandidates.length > limit;
    const docsTruncated = docCandidates.length > limit;
    const goneTruncated = goneCandidates.length > limit;
    const rowPage = rowCandidates.slice(0, limit);
    const docPage = docCandidates.slice(0, limit);
    const gonePage = goneCandidates.slice(0, limit);

    /*
     * **The frontier of each side, and the answer stops at the lowest of the three.**
     *
     * A side that was not cut short has been read to the ceiling, so it constrains nothing; a side
     * that was cut short constrains the answer to the last value it reached. Taking the minimum is
     * what stops a truncated document page being skipped because the row page happened to run
     * further.
     */
    const rowFrontier = rowsTruncated ? Number(rowPage[rowPage.length - 1]!.rev) : Number.POSITIVE_INFINITY;
    const docFrontier = docsTruncated ? Number(docPage[docPage.length - 1]!.seq) : Number.POSITIVE_INFINITY;
    const goneFrontier = goneTruncated ? Number(gonePage[gonePage.length - 1]!.rev) : Number.POSITIVE_INFINITY;
    const frontier = Math.min(rowFrontier, docFrontier, goneFrontier);
    const complete = frontier === Number.POSITIVE_INFINITY;

    const rows = rowPage.filter((row) => Number(row.rev) <= frontier);
    const documents = docPage.filter((row) => Number(row.seq) <= frontier);
    const removed = gonePage.filter((row) => Number(row.rev) <= frontier);

    /*
     * A complete page has read everything up to the ceiling on every side, so the ceiling is where the
     * reader stands — including past numbers no row carries (a rolled-back transaction's, a document's
     * updates folded into a snapshot). A page cut short stands at the last number it sent.
     */
    const scanned = complete
        ? Math.max(watermark, ceiling)
        : Math.max(
              watermark,
              ...rows.map((row) => Number(row.rev)),
              ...documents.map((row) => Number(row.seq)),
              ...removed.map((row) => Number(row.rev))
          );
    // Truncation only: a page held below the ceiling is not "incomplete", it is up to date as of
    // the ceiling, and a reader that looped on it would spin until the writer it waits for finished.
    return { rows, documents, removed, scanned, complete };
}

/** The index of the first id strictly greater than `after`, by binary search. */
function upperBound(sorted: readonly string[], after: string): number {
    let low = 0;
    let high = sorted.length;
    while (low < high) {
        const middle = (low + high) >> 1;
        if (sorted[middle]! <= after) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    return low;
}

/**
 * Every container an account may read: the seeds, and everything beneath them.
 *
 * ### Why this is a loop and not a recursive CTE
 *
 * It was one, and the rule it expressed was right — the seeds are what this account owns and what has
 * been granted to it, and readability is inherited down the tree. What was wrong was what Postgres
 * did with it. A recursive CTE's cardinality is guessed at ten times the seed, so for an account
 * owning ten thousand containers the recursive term is estimated at **712,789 rows against 2,677
 * actual**, and against an estimate like that a merge join looks cheaper than index lookups. The plan
 * it chose sequentially scanned and *externally sorted the entire `container` table* once per level
 * of depth — `Seq Scan on container child (actual rows=65341)`, `Sort Method: external sort
 * Disk: 2944kB`, `loops=4` — and did it again for every page of the copy.
 *
 * That is a cliff rather than a slope: for an account with one container the planner picks the index
 * and the same query costs 1.3 ms, and it is only once *your own* set is large that it gives up and
 * reads the instance. So the cost of a big account's copy was set by how much **everybody else** had,
 * which is exactly backwards.
 *
 * A level at a time, the frontier is a real array rather than an estimate, so every level is an index
 * range scan on `container_parent_sort_idx` over the frontier — and nothing outside the readable set
 * is ever touched. Measured on the development instance (64,100 containers), whole readable set:
 *
 * | readable | as a CTE, per copy | as a descent |
 * |---|---|---|
 * | 5,276 | 492 ms | **23 ms** |
 * | 10,068 | 990 ms | **28 ms** |
 * | 15,565 | 1,536 ms | **42 ms** |
 *
 * A descent still dedupes, for a reason that is not about cycles — see the comment on `seen` below.
 * The loop is bounded anyway, because a corrupt parent chain must not be able to spin a request for
 * ever.
 */
async function readableIds(tx: Executor, userId: string): Promise<string[]> {
    const seeds = await tx.execute<{ id: string; live: boolean }>(sql`
        select c.id, c.deleted_at is null as live from ${containers} c where c.owner_id = ${userId}
        union
        select c.id, c.deleted_at is null as live
        from ${aclGrants} g
        join ${containers} c on c.id = g.container_id
        where g.subject_type = 'user' and g.subject_id = ${userId}
    `);

    /*
     * **Descended through, and returned only if live.**
     *
     * A container in the trash is still a parent: its children are readable, and a copy that stopped
     * at it would silently lose whole subtrees the moment somebody deleted a folder. So the frontier
     * carries everything and the answer carries what a copy may hold — which is the same distinction
     * the old query drew with a `where` clause after the recursion.
     *
     * ### The dedupe, which containment being a tree does *not* make unnecessary
     *
     * It is tempting to leave this out: one parent per container and no cycles (ADR 0003) means a
     * descent cannot reach anything twice. That is true of the descent and false of the whole, because
     * **the seeds nest**. Own a folder and also own the document inside it — the ordinary case, since
     * everything you make is yours — and that document is both a seed and a descendant of one. The
     * recursive CTE this replaced deduped with `union` and never had to say so.
     *
     * The version without it shipped for as long as it took one test to run: every page of the copy
     * held the same rows twice, so the keyset cursor jumped, and paging a set of 27 by two returned 2.
     */
    const seen = new Set<string>();
    const live: string[] = [];
    const take = (row: { id: string; live: boolean }): boolean => {
        if (seen.has(row.id)) {
            return false;
        }
        seen.add(row.id);
        if (row.live) {
            live.push(row.id);
        }
        return true;
    };

    let frontier = seeds.filter(take).map((row) => row.id);

    // A tree deep enough to reach this is a corrupt one; the bound is what stops a cycle spinning.
    for (let level = 0; level < maxTreeDepth && frontier.length > 0; level += 1) {
        /*
         * `sql.param`, because drizzle spreads a bare array into one placeholder per element — which
         * for a frontier of ten thousand is ten thousand parameters and, at the first level of a real
         * account, a syntax error where the cast should be. One parameter, one array, one plan.
         */
        const next = await tx.execute<{ id: string; live: boolean }>(sql`
            select c.id, c.deleted_at is null as live
            from ${containers} c
            where c.parent_id = any(${sql.param(frontier)}::uuid[])
        `);
        frontier = next.filter(take).map((row) => row.id);
    }

    /*
     * Sorted here rather than by the database, so that a page is a slice of an array instead of a
     * filter over the whole set. Postgres orders `uuid` by its sixteen bytes and the canonical text
     * is those bytes in hex with dashes at fixed positions, so the two orders are the same one — the
     * keyset cursor a client hands back still means what it meant.
     */
    return live.sort();
}

/** The change feed and the first-copy pages over it; the comment at the top of this file is the design. */
export class ChangeFeed {
    private readonly settleInterval: SQL;
    /** How far every answer lags the present (`CHANGE_SETTLE_SECONDS`). See {@link horizon}. */
    readonly settleMs: number;
    /** The highest ceiling this process has answered with; see {@link now}. */
    private ceilingFloor = 0;

    /**
     * The readable set of each copy that is in progress, keyed by reader.
     *
     * Not a cache of a query — a **snapshot of one copy**, which is the reason it is allowed to be
     * stale. `firstCopy` reads the clock before its first page and the reader keeps that watermark,
     * so everything that happens while the copy runs is the feed's to report afterwards; a page that
     * quietly noticed a container created two pages ago would be reporting it *without* advancing
     * anything, which is how a copy ends up holding a row the feed will never mention again. A fixed
     * set for the length of a copy is the stronger guarantee, not the weaker one.
     *
     * Per process, and deliberately: two servers behind a load balancer each derive it once, which
     * is a miss, not a fault. Nothing is shared and nothing has to be invalidated.
     */
    private readonly copySets = new Map<string, { ids: string[]; touched: number }>();

    constructor(
        private readonly db: Database,
        private readonly acl: AclService,
        /** See `CHANGE_SETTLE_SECONDS`. Zero switches the lag off (tests); open writers still bound every answer. */
        settleSeconds = 60
    ) {
        // Interpolated rather than parameterised: an `interval` cannot take a bind parameter, and the
        // value has already been through `z.coerce.number().int()` before it reaches here.
        this.settleInterval = sql.raw(`interval '${Math.max(0, Math.trunc(settleSeconds))} seconds'`);
        this.settleMs = Math.max(0, Math.trunc(settleSeconds)) * 1000;
    }

    /**
     * The changes past `watermark` for this account, up to one frontier, with the watermark a reader
     * should store next. Rows and documents are the ones it may read; removals are every removal,
     * unfiltered, for the reason the module comment gives (ADR 0103).
     */
    async since(userId: string, watermark: number, limit: number): Promise<Changes> {
        // The ceiling first, in statements of its own: every number at or below it has landed by the
        // time it is known, so the scans below — later statements, later snapshots — see all of them.
        const ceiling = await this.now();
        const { rowCandidates, docCandidates, goneCandidates } = await this.candidates(watermark, ceiling, limit);
        const { rows, documents, removed, scanned, complete } = framePage(
            watermark,
            ceiling,
            limit,
            rowCandidates,
            docCandidates,
            goneCandidates
        );

        /*
         * **Filtered after the scan, and the watermark is not.** The candidate set is what the clock
         * says changed; what this account may *see* of it is a separate question, answered for the
         * whole page in one walk. Advancing the watermark by what survived the filter would mean an
         * account that can read none of a busy region never gets past it.
         */
        const readable = await this.acl.resolveMany(userId, [
            ...new Set([...rows.map((row) => row.id), ...documents.map((row) => row.container_id)])
        ]);

        /*
         * `hasChildren`, for the rows that survived — one query for the page, not one per row.
         *
         * It is the field a DTO cannot be assembled without and the one the feed has no business
         * guessing at: a container that claims none and has some draws no expander, and the folder
         * simply cannot be opened. Shared with `ContainerService` rather than reimplemented, because
         * two of these would drift and only the sidebar would ever notice.
         */
        const visible = rows.filter((row) => readable.has(row.id));
        const children = await childCounts(
            this.db,
            visible.map((row) => row.id)
        );

        return {
            rows: visible.map((row) => ({
                container: toDto(rowToContainer(row), readable.get(row.id)!, children.get(row.id) ?? false),
                rev: Number(row.rev)
            })),
            documents: documents
                .filter((row) => readable.has(row.container_id))
                .map((row) => ({ containerId: row.container_id, kind: row.doc_kind as "content" | "tree" })),
            removed: removed.map((row) => row.container_id),
            watermark: scanned,
            now: ceiling,
            complete
        };
    }

    /**
     * One page more than asked for of each side of the clock — changed rows, documents, removals —
     * past `watermark` and no further than `ceiling`.
     */
    private async candidates(
        watermark: number,
        ceiling: number,
        limit: number
    ): Promise<{
        rowCandidates: ContainerColumns[];
        docCandidates: DocCandidate[];
        goneCandidates: GoneCandidate[];
    }> {
        // One more than asked for, which is how "there is more" is known without a second count.
        // `deleted_at` comes back as a string rather than a `Date`: a raw template has no column type
        // for the driver to parse against, which is the same reason the writes in this codebase carry
        // an explicit `::timestamptz`. Formatted below rather than trusted to have a method.
        const rowCandidates = await this.db.execute<ContainerColumns>(sql`
            select
                id, parent_id, deleted_at, rev,
                type, plugin_id, sort_key, title, icon, color, owner_id, config, link_target_id,
                created_at, updated_at, source_created_at, source_updated_at
            from ${containers}
            where rev > ${watermark} and rev <= ${ceiling}
            order by rev asc
            limit ${limit + 1}
        `);

        /*
         * Each document's first change past the watermark, **in clock order** (2026-12-14).
         *
         * Two things this used to get wrong. It read `crdt_update` alone, and compaction deletes the
         * updates it folds into a snapshot — thirty seconds after an edit, or after two hundred — so a
         * reader away for longer than that was never told a document had changed: a mail body, a
         * chat message, a page beside its category stayed as they were. The snapshot keeps the
         * highest number it folded (`through_seq`), which is the change the updates would have
         * reported. And it was ordered by container id under the limit, which `framePage` reads as
         * clock order: past a thousand documents, ones outside the first slice by id were skipped.
         */
        const docCandidates = await this.db.execute<DocCandidate>(sql`
            select container_id, doc_kind, seq from (
                select distinct on (container_id, doc_kind) container_id, doc_kind, seq
                from (
                    select container_id, doc_kind, seq
                    from ${crdtUpdates}
                    where seq > ${watermark} and seq <= ${ceiling}
                    union all
                    select container_id, doc_kind, through_seq as seq
                    from ${crdtSnapshots}
                    where through_seq > ${watermark} and through_seq <= ${ceiling}
                ) changes
                order by container_id, doc_kind, seq asc
            ) firsts
            order by seq asc
            limit ${limit + 1}
        `);

        const goneCandidates = await this.db.execute<GoneCandidate>(sql`
            select container_id, rev
            from ${containerRemovals}
            where rev > ${watermark} and rev <= ${ceiling}
            order by rev asc
            limit ${limit + 1}
        `);

        return { rowCandidates, docCandidates, goneCandidates };
    }

    /**
     * **Everything this account can read, one page at a time** (ADR 0103).
     *
     * The half {@link since} is not, and cannot be made into. A feed is a scan over the instance's
     * clock with an ACL filter applied afterwards, which is exactly right for keeping a copy current
     * — the changes are few and they are recent — and exactly wrong for starting one, because a
     * reader holding nothing then pages the whole clock to find its own three containers. Measured on
     * the development instance: 58,595 containers, a clock past 620,000, about 1,250 pages.
     *
     * This scans the other way round. The ACL decides the set **first**:
     *
     * - the seeds are the containers this account owns and the containers granted to it, at any
     *   depth — which is precisely the two ways `filterReadable` can answer yes;
     * - the set is those and everything beneath them, because readability is inherited down the tree.
     *
     * So this is the same rule as the guard, run in the other direction, and that is the whole
     * argument for it being allowed to exist. It decides nothing the guard does not already decide;
     * it enumerates what the guard would say yes to instead of asking it once per candidate. If the
     * two ever disagree, this one is wrong.
     *
     * Trashed containers are left out. A first copy is what this account can *open*, and a restore
     * bumps `rev`, so anything that comes back out of the trash arrives on the feed as an ordinary
     * change.
     */
    async firstCopy(userId: string, after: string | undefined, limit: number): Promise<FirstCopy> {
        // Read before the page rather than after it, for the same reason `since` reads it before its
        // scan: a reader keeps the watermark from its **first** page, so anything that changes while
        // the copy is running has to be reported by the feed afterwards rather than fall in the gap.
        const now = await this.now();

        // `ContainerColumns`, not drizzle's `ContainerRow`: a raw `execute` hands back the database's own
        // snake_case column names, and `rowToContainer` is written against those so that one function
        // builds every container the platform answers with.
        const readable = await this.readableSet(userId, after);

        /*
         * **The page is chosen here and only then fetched.**
         *
         * Asking the database for `id = any(<the whole readable set>) order by id limit n` makes
         * every page hash ten thousand ids to hand back a thousand. The set is already in hand and
         * already in the database's own order, so the page is a slice of it and the query fetches
         * exactly the rows the slice names.
         */
        const first = after ? upperBound(readable, after) : 0;
        const wanted = readable.slice(first, first + limit + 1);
        const rows =
            wanted.length === 0
                ? []
                : await this.db.execute<ContainerColumns>(sql`
                      select c.*
                      from ${containers} c
                      where c.id = any(${sql.param(wanted)}::uuid[])
                      order by c.id
                  `);

        const page = rows.slice(0, limit);
        // The reader's own level per row, from the same walk the guard uses. Not assumed from the
        // seed it was reached through: a grant deeper in the tree outranks the one that let this
        // reader in, and `resolveMany` is the one place that rule lives.
        const levels = await this.acl.resolveMany(
            userId,
            page.map((row) => row.id)
        );
        const children = await childCounts(
            this.db,
            page.map((row) => row.id)
        );

        return {
            /*
             * **Filtered against the ACL as it stands now, rather than defaulted.**
             *
             * The set this page's ids came from is derived once per copy and held for five minutes
             * (see {@link readableSet}), which is what makes a copy proportional to what somebody can
             * read. It is therefore a set that can go *stale mid-copy*, and there is one way for it
             * to go stale that matters: a grant revoked between two pages.
             *
             * `resolveMany` is asked per page and already knew — it simply returns nothing for a
             * container this reader has lost. The row was then sent anyway, with `permission`
             * defaulted to `"view"`, which invented an answer for the one case where the ACL had
             * given a real one. So somebody removed a person from a share, was told it was done, and
             * that person's copy went on being handed rows — title, type, config, where it sits —
             * for the rest of the copy.
             *
             * A default is the wrong shape here whatever it defaults to: this map is the permission
             * check, and a row it does not name is a row this reader may not have. `since()` has
             * always read it that way.
             */
            rows: page
                .filter((row) => levels.has(row.id))
                .map((row) => toDto(rowToContainer(row), levels.get(row.id)!, children.get(row.id) ?? false)),
            /*
             * From the page as it was **read**, not as it was filtered. The cursor is a position in
             * an id-ordered set rather than a count of what came back, and both readers page on it
             * alone: `ContainerPush.pushEverything` answers a page with nothing in it with an empty
             * frame and carries on, and the desktop walk ends only on a `null`. A short page is
             * therefore a page, not the end of one.
             */
            // Always empty since ADR 0135: nothing reads the embed edges any more. Still sent, because
            // installed desktop apps validate this response with a schema that requires the field.
            references: [],
            nextCursor: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
            /*
             * **The denominator, from the set this page was sliced out of.**
             *
             * `readableSet` is materialised in full to take a page from it, so its length is the
             * count of everything this reader can read and costs nothing to report. Without it a copy
             * has only numbers that count what has already arrived, and a progress bar built on those
             * reads `N of N` from the first page — which is what it did.
             *
             * The *unfiltered* length on purpose: `rows` above drops anything whose grant was revoked
             * mid-copy, and a total that shrank as pages went by would make a bar go backwards. It is
             * the size of the job as it was understood when the copy began, which is what somebody
             * watching a bar is being told.
             */
            total: readable.length,
            now
        };
    }

    /**
     * The readable set for this page of a copy — derived once, then reused until the copy ends.
     *
     * ### Why this is not per page
     *
     * The descent is cheap in the size of the *instance* and linear in the size of what **this**
     * account can read, which is the right shape (ADR 0103) and still the wrong total: a copy is a
     * page at a time, so deriving it per page makes a whole copy quadratic in the account's own size.
     * Measured against a million-container instance holding one account of 100,000: the descent is
     * 356 ms, and a copy at a thousand rows a page ran it a hundred times — **35.6 seconds** spent
     * deciding the same thing over and over, to hand back rows that cost a fraction of it to fetch.
     * Once per copy it is 0.36 s.
     *
     * ### What a page without `after` means
     *
     * The first page of a copy, so it always derives afresh. That is what makes a restarted copy
     * honest — a reader that begins again gets the instance as it is now, not as it was when it gave
     * up — and it is why this needs no expiry beyond the one that reclaims memory.
     */
    private async readableSet(userId: string, after: string | undefined): Promise<string[]> {
        const now = Date.now();
        for (const [key, held] of this.copySets) {
            if (now - held.touched > copySetTtlMs) {
                this.copySets.delete(key);
            }
        }

        const held = after === undefined ? undefined : this.copySets.get(userId);
        if (held) {
            // Deleted and re-inserted rather than updated in place, so that a Map's insertion order
            // is genuinely least-recently-used and the eviction below cannot drop a copy that is
            // still running in favour of one that stalled.
            held.touched = now;
            this.copySets.delete(userId);
            this.copySets.set(userId, held);
            return held.ids;
        }

        /*
         * **Without the JIT, and measured rather than assumed.**
         *
         * On the development instance — 64,100 containers, about 9,700 of them readable by the
         * account asked about — this took **245 ms**, of which the JIT's own `Generation + Inlining
         * + Optimization + Emission` was **147 ms**; with `jit = off`, 88 ms. A read that estimates
         * expensive and then does comparatively little is exactly the shape that crosses
         * `jit_above_cost` and loses: thirty-five functions compiled to save less than they cost.
         *
         * `SET LOCAL`, so it lasts for this transaction and nothing else — a server-wide
         * `jit_above_cost` would be somebody's infrastructure decision made from inside one query.
         * The cost is one transaction around a read that is now made once per copy.
         */
        const ids = await this.db.transaction(async (tx) => {
            await tx.execute(sql`set local jit = off`);
            return readableIds(tx, userId);
        });

        this.copySets.delete(userId);
        this.copySets.set(userId, { ids, touched: now });

        // Least recently used first, and never this copy's own set — an account whose set is larger
        // than the whole cap keeps it and every other copy pays per page, which is the right way
        // round: the alternative is one account that can never finish a copy at all.
        let total = 0;
        for (const set of this.copySets.values()) {
            total += set.ids.length;
        }
        for (const [key, set] of this.copySets) {
            if (total <= copySetIdCap || key === userId) {
                break;
            }
            total -= set.ids.length;
            this.copySets.delete(key);
        }
        return ids;
    }

    /**
     * Forget every held readable set, because a grant changed somewhere on this instance.
     *
     * The filter in {@link firstCopy} is what makes a revoked grant safe; this is what stops the
     * rows being read at all. Without it a copy in flight goes on selecting, resolving and counting
     * children for containers it is about to discard, for as long as the set is held.
     *
     * **All of them, not the reader's.** After a revoke the person who lost the grant is no longer
     * named by anything — that is what was revoked — so there is nobody to look up. Sets are only
     * held while a first copy is actually running, an ACL change is a person clicking Save in a
     * dialog, and the cost of being wrong here is one re-derivation. Cheap, in the direction that
     * fails safe.
     *
     * A `moved` change can narrow what somebody reaches too, and deliberately does not come through
     * here: the filter covers it, moving a row is something people do all day, and dropping every
     * copy set on each drag would trade a bounded amount of wasted reading for the descent ADR 0103
     * exists to keep rare.
     */
    forgetCopySets(): void {
        this.copySets.clear();
    }

    /**
     * The newest revision on any side, settled or not — where a watermark would stand if nothing were
     * held back. A catch-up that ended below it has a tail still to send (`ws/containers.ts`).
     */
    async latest(): Promise<number> {
        return this.highest(clockSources);
    }

    /**
     * **The ceiling**: the highest committed number below which nothing can still be in flight — what
     * a reader may store, and what bounds every answer of {@link since}. The module comment has the
     * argument; {@link horizon} is the instant it is drawn at.
     *
     * The highest number on any side whose row was written before the horizon. Not the sequence's
     * `last_value`, which counts numbers handed out to transactions that may not have committed. Not
     * the lowest of three per-side ceilings either, which it was until 2026-12-14: a row written
     * before the horizon is below everything in flight whichever table it is in, and a side that has
     * been quiet puts no bound on anything.
     *
     * **Never lower than an answer this process has already given.** A ceiling once true stays true —
     * the numbers below it have landed, and nothing draws below them again — so `ceilingFloor` is kept
     * and only ever raised. It is what a writer that began long ago but drew late would otherwise pull
     * back, and what the answer is while a writer's start cannot be seen at all; each side's scan
     * stops at it, so a long-lived writer costs a walk over what changed since the last answer rather
     * than over everything it has held back.
     */
    async now(): Promise<number> {
        const horizon = await this.horizon();
        if (horizon === "-infinity") {
            return this.ceilingFloor;
        }
        const floor = this.ceilingFloor;
        const found = await Promise.all(
            clockSources.map(async (source) => {
                const rows = await this.db.execute<{ clock: string }>(sql`
                    select clock from (${source}) s
                    where at < ${horizon}::timestamptz and clock > ${floor}
                    order by clock desc
                    limit 1
                `);
                return rows.length === 0 ? 0 : Number(rows[0]!.clock);
            })
        );
        this.ceilingFloor = Math.max(this.ceilingFloor, ...found);
        return this.ceilingFloor;
    }

    /**
     * **The instant before which every number drawn from the clock has landed** — committed or rolled
     * back — as Postgres's own text, so the microseconds survive the round trip; `-infinity` when
     * that cannot be known.
     *
     * - `nextval` holds a `RowExclusiveLock` on `note_change_seq` until its transaction ends, so the
     *   lock's holders are exactly the transactions that may hold a number nobody can see yet (a
     *   prepared transaction has no `pid`), and each one drew after its `xact_start`.
     * - `statement_timestamp()` rather than the clock: a writer that begins after this statement does
     *   draws after it, and the time has to be read before the locks are.
     * - **`-infinity` for a holder whose start is hidden**, because a holder nobody can date may have
     *   drawn at any time. `pg_locks` is readable by every role, but `pg_stat_activity` shows another
     *   role's `xact_start` and `state` only to a member of `pg_read_all_stats` — the server's own
     *   sessions are always visible to it, and a deployment where anything else writes containers
     *   under another role has to grant that, or the feed holds still while such a writer is open.
     *   A holder that is visible and idle began after the activity was read, so after this statement.
     * - The window, `CHANGE_SETTLE_SECONDS`, still applies: a lag every position keeps behind the
     *   present, which no longer has anything to do with whether the answer is safe.
     */
    private async horizon(): Promise<string> {
        const rows = await this.db.execute<{ horizon: string }>(sql`
            select least(
                statement_timestamp() - ${this.settleInterval},
                (select min(coalesce(
                            a.xact_start,
                            case when a.state is null then '-infinity'::timestamptz else statement_timestamp() end
                        ))
                    from pg_locks l
                    left join pg_stat_activity a on a.pid = l.pid
                    where l.locktype = 'relation'
                      and l.database = (select oid from pg_database where datname = current_database())
                      and l.relation = 'note_change_seq'::regclass
                      and l.pid is distinct from pg_backend_pid()
                ) - ${inFlightMargin}
            )::text as horizon
        `);
        return rows[0]?.horizon ?? "-infinity";
    }

    /**
     * The highest number that exists on any side.
     *
     * What {@link latest} answers. Each is the first row of that side's `rev` index.
     */
    private async highest(sources: readonly SQL[]): Promise<number> {
        const maxima = await Promise.all(
            sources.map(async (source) => {
                const rows = await this.db.execute<{ value: string | null }>(
                    sql`select (select max(clock) from (${source}) s) as value`
                );
                const value = rows[0]?.value;
                return value === null || value === undefined ? 0 : Number(value);
            })
        );
        return Math.max(0, ...maxima);
    }
}

/**
 * The sides of the clock, each as `(clock, at)`: the number and a time no earlier than it was drawn.
 *
 * `at` is `clock_timestamp()` taken in the same row as `nextval` — after it, since the number is the
 * first column and the trigger draws before it stamps (migration 0014) — which is what lets
 * {@link ChangeFeed.now} compare it with a transaction's start; a snapshot's is later still. A source
 * added here needs an `at` that cannot come before its number was drawn, or the ceiling stops being
 * safe.
 */
const clockSources: readonly SQL[] = [
    sql`select rev as clock, updated_at as at from ${containers}`,
    sql`select seq as clock, created_at as at from ${crdtUpdates}`,
    sql`select rev as clock, created_at as at from ${containerRemovals}`,
    // A compacted document's updates are gone, and its snapshot's `through_seq` stands for the last of
    // them (see `candidates`). Without it here, a document edited last on a quiet instance and then
    // compacted put its number above every remaining row, and the ceiling never reached it. The
    // snapshot is written after the update it folds committed, so its time is a late bound, not an early one.
    sql`select through_seq as clock, created_at as at from ${crdtSnapshots}`
];

/**
 * How far before the oldest open writer's start the horizon is put: slack for the wall clock both
 * times are read from, which can be slewed between the two readings. Microseconds separate a number
 * from its row's time; this is a thousand times that.
 */
const inFlightMargin = sql.raw(`interval '10 milliseconds'`);

/**
 * A container's own columns, as the raw feed and first-copy queries select them.
 *
 * Snake case and strings, because `db.execute` on a raw template has no column types for the driver to
 * parse against — the same reason the writes in this file carry an explicit `::timestamptz`. The whole
 * row is selected rather than four columns because the feed carries the DTO now (ADR 0103).
 */
interface ContainerColumns extends Record<string, unknown> {
    id: string;
    parent_id: string | null;
    deleted_at: string | Date | null;
    rev: string;
    type: string;
    plugin_id: string;
    sort_key: string;
    title: string;
    icon: string | null;
    color: string | null;
    owner_id: string;
    config: unknown;
    link_target_id: string | null;
    created_at: string | Date;
    updated_at: string | Date;
    /**
     * The source's own dates (a mail's, a chat message's). Read with the rest since 2026-12-14: they
     * were left out, so every row a catch-up or a first copy sent said `null` here and overwrote the
     * true dates a live row had carried — mail and chat drawn in the mirror's order after a reconnect.
     */
    source_created_at: string | Date | null;
    source_updated_at: string | Date | null;
}

/**
 * The raw row in the shape {@link toDto} takes, so that one function builds every container the
 * platform hands out and the feed cannot answer with a subtly different DTO than
 * `GET /api/containers/:id` does.
 */
function rowToContainer(row: ContainerColumns): ContainerRow {
    return {
        id: row.id,
        type: row.type,
        pluginId: row.plugin_id,
        parentId: row.parent_id,
        sortKey: row.sort_key,
        title: row.title,
        icon: row.icon,
        color: row.color,
        ownerId: row.owner_id,
        config: row.config,
        linkTargetId: row.link_target_id,
        rev: Number(row.rev),
        createdAt: asDate(row.created_at),
        updatedAt: asDate(row.updated_at),
        sourceCreatedAt: row.source_created_at ? asDate(row.source_created_at) : null,
        sourceUpdatedAt: row.source_updated_at ? asDate(row.source_updated_at) : null,
        deletedAt: row.deleted_at === null ? null : asDate(row.deleted_at)
    } as ContainerRow;
}

function asDate(value: string | Date): Date {
    return value instanceof Date ? value : new Date(value);
}
