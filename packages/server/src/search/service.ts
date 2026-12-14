import { searchQuerySchema, type SearchHit, type SearchQuery, type SearchResponse } from "@note/protocol";
import { eq, sql, type SQL } from "drizzle-orm";
import { maxTreeDepth, type AclService } from "../containers/acl.js";
import { shownCreatedAt, shownUpdatedAt } from "../containers/dates.js";
import type { ContainerTypeRegistry } from "../containers/registry.js";
import type { ContainerService } from "../containers/service.js";
import type { TextProjectionService } from "../containers/text.js";
import type { CrdtService } from "../crdt/service.js";
import type { Database } from "../db/index.js";
import { containers, searchDocuments } from "../db/schema.js";
import {
    escapeHtmlSql,
    excerptTitleSql,
    fuzzyCandidate,
    fuzzyMatchSql,
    fuzzyThreshold,
    groupSearchPaths,
    nameContainsPattern,
    nameContainsSql,
    nameTierSql,
    parseSearchWords,
    rankOrderSql,
    rankSql,
    refreshPathsSql,
    searchHitFromRow,
    searchMatchSql,
    searchTextConfig,
    snippetSql,
    type SearchWords
} from "@note/search-sql";
import type { Jobs } from "../jobs/queue.js";
import type { Logger } from "../logger.js";

/**
 * Full-text search. One `search_document` row per container, maintained by a
 * background job whenever a container's CRDT settles, it is renamed, or a blob's text extraction
 * finishes; queried with `websearch_to_tsquery` and filtered by the same ACL walk as every other read.
 */

/** A second name for something indexed elsewhere; see {@link SearchService.index}. */
const linkType = "link";
/** A range of a document, whose words the document itself already carries (ADR 0011). */
const sectionType = "document.section";
/** The same, one shape down: a fenced block, whose text is in the page that holds it (ADR 0084). */
const codeType = "document.code";
/** Types whose words belong to a container that is indexed already. */
const derivedTypes = [sectionType, codeType];

/**
 * How long an `index` job waits before it becomes runnable. The delay *is* the debounce: BullMQ drops
 * a second job with a key that is already waiting (ADR 0006), so half a second of typing after a
 * settle still costs one index. Short enough that a user who stops typing and searches immediately
 * finds what they just wrote.
 */
const indexDelay = 500;

/**
 * How many stale rows one sweep repairs. The sweep piggybacks on every `index` job, so this is a
 * per-job bound rather than a total: a backlog is worked off over the next few settles instead of
 * holding one job open across the whole table.
 */
const sweepBatch = 20;

/**
 * How many index rows one `search` call may examine before the ACL filter, and in how many rounds.
 * The filter removes rows, so the ranked scan has to over-fetch; without a bound a query whose every
 * hit belongs to somebody else would walk the entire index. 4 × 512 = 2048 rows is the ceiling, which
 * covers the deepest page the DTO allows (offset 1000 + limit 50) as long as most hits are readable,
 * and gives up honestly — reporting `hasMore` — when they are not.
 */
const maxScanRounds = 4;
const maxScanBatch = 512;

/**
 * **The server owns the snippet's escaping, not the client.** `ts_headline` is a text function: it
 * will happily hand back a `<script>` that was in the document, and a snippet is the one field the UI
 * has to render as markup rather than text in order to show the highlight. Escaping here means the
 * client may render a snippet with only `<mark>` allowed and be certain that is all it can contain;
 * escaping there would mean every consumer — the search panel, the agent, a future mail digest — has
 * to remember.
 *
 * The rule itself lives in `@note/search-sql`, along with the headline options and the text search
 * configuration below: the desktop app's PGlite index has to spell all three identically, or a
 * snippet means something different depending on whether the network was up (ADR 0041).
 */

/** The text search configuration, cast because `websearch_to_tsquery(text, text)` does not exist. */
const textConfig = sql`${searchTextConfig}::regconfig`;

/**
 * The `tsquery` a set of words asks for, with the word still being typed matched as a prefix.
 *
 * `parseSearchWords` decides *which* word that is and the reasoning is all there; this is the SQL, and
 * it is written a second time in the desktop's `store/search.ts` because the two sides bind parameters
 * differently. Keep them the same shape: a divergence here is visible — the wrong things come back —
 * where a divergence in the split would not be.
 *
 * `quote_literal` rather than string building. The lexeme has already had `to_tsquery`'s operators
 * stripped out of it, so this is the second of two answers to the same question, and the cheaper one
 * to be certain about.
 */
function tsQueryFor(words: SearchWords): SQL {
    const prefixed = sql`to_tsquery(${textConfig}, quote_literal(${words.prefix}) || ':*')`;
    if (words.prefix === "") {
        return sql`websearch_to_tsquery(${textConfig}, ${words.head})`;
    }
    if (words.head === "") {
        return prefixed;
    }
    const head = sql`websearch_to_tsquery(${textConfig}, ${words.head})`;
    return words.combine === "or" ? sql`(${head} || ${prefixed})` : sql`(${head} && ${prefixed})`;
}

/**
 * How alike a title is to what the reader typed, with the query bound rather than interpolated.
 *
 * The expression itself is `@note/search-sql`'s, because `word_similarity` is **not symmetric** and
 * the two databases getting its arguments the wrong way round is a divergence no test would fail and
 * every long title would feel. Drizzle binds values through its template, so the shared text is split
 * on a sentinel and the parameter goes in the middle — which keeps the one thing that matters, the
 * shape of the call, in the one place that owns it.
 */
function similarityTo(needle: string): SQL {
    return bound(fuzzyMatchSql("sd.title", "\u0000"), needle);
}

/** A shared fragment with its one placeholder (`\u0000`) replaced by a bound text parameter. */
function bound(fragment: string, value: string): SQL {
    const [before, after] = fragment.split("\u0000");
    return sql`${sql.raw(before ?? "")}${value}::text${sql.raw(after ?? "")}`;
}

type CandidateRow = {
    container_id: string;
};

type HitRow = {
    container_id: string;
    type: string;
    title: string;
    icon: string | null;
    snippet: string;
    /** `execute` runs through postgres.js's `unsafe`, which hands every column back as text. */
    rank: string;
    updated_at: string;
    created_at: string;
};

type PathRow = {
    origin: string;
    id: string;
    title: string;
    type: string;
};

/** Everything one pass over the index needs, fixed for the whole of one search. */
interface ScanContext {
    userId: string;
    words: string;
    excerptTypes: SQL;
    subtree: { cte?: SQL; filter: SQL } | undefined;
    filters: SQL[];
    matches: SQL;
    ranking: SQL;
    /** How many readable ids the page needs: `offset + limit + 1`. */
    needed: number;
    batch: number;
}

/** The `where` that matches what was typed and the `order by` that ranks it, for the text scan. */
function matchAndRank(words: string): { matches: SQL; ranking: SQL } {
    // Without words there is nothing to match and nothing to rank by, so the filters stand alone
    // and the order is the only one that means anything: most recently changed first.
    // A name is also matched as a run of characters (`notes` in `meeting-notes.md`), and any name
    // hit ranks above every body hit: `nameTierSql` has the measurement that made that a tier.
    const pattern = nameContainsPattern(words);
    // Whether a row's title is an excerpt, read against the `excerpt_types` the query carries.
    const excerpt = excerptTitleSql("sd.type", "query.excerpt_types");
    // A folder's name counts towards finding what is in it (`test note`), but only inside a tree
    // this person owns: the names of the folders above something shared with them were not shared
    // with them (`searchMatchSql`). `owner.owned` is the lateral join in the scan below.
    const pathAllowed = "owner.owned";
    const textMatch = sql.raw(searchMatchSql("sd.tsv", "query.tsq", pathAllowed));
    const matches =
        words === ""
            ? sql`true`
            : pattern === ""
              ? textMatch
              : sql`(${textMatch} or (not ${sql.raw(excerpt)} and ${bound(nameContainsSql("sd.title", "\u0000"), pattern)}))`;
    const tier = nameTierSql(
        "sd.title",
        "query.needle",
        "query.tsq",
        { vectorColumn: "sd.tsv", allowedSql: pathAllowed },
        excerpt
    );
    // A name first, then text that matched about as well, then what happened most recently.
    const ranking =
        words === ""
            ? sql`sd.shown_updated_at desc, sd.container_id desc`
            : sql`${sql.raw(tier)} asc, ${sql.raw(rankOrderSql("sd.tsv", "query.tsq", excerpt))} desc, sd.shown_updated_at desc, sd.container_id desc`;
    return { matches, ranking };
}

/** What writing a container's index row reads of the container. */
interface IndexedContainer {
    id: string;
    rootId: string;
    type: string;
    title: string;
    /** `updated_at` at the column's own precision, as text. */
    updatedAtExact: string;
    createdAt: Date;
    updatedAt: Date;
    sourceCreatedAt: Date | null;
    sourceUpdatedAt: Date | null;
}

/** Maintains the `search_document` index and answers searches over it; the file comment above is the design. */
export class SearchService {
    constructor(
        private readonly db: Database,
        private readonly acl: AclService,
        /**
         * Subscribed to in {@link start} for renames and moves. The index still *reads* `container`
         * directly — it needs a soft-deleted row and a timestamp, which is below what the service's
         * guarded API returns.
         */
        private readonly containers: ContainerService,
        private readonly crdt: CrdtService,
        private readonly jobs: Jobs,
        /**
         * Where a container's body comes from, and the whole of it (ADR 0036).
         *
         * The indexer used to derive text itself, from a list of layouts it recognised — which is how
         * a mirrored mail could be readable by the agent and unfindable by search at the same time,
         * and why `type === "document"` skipped the five other types that declare `document@1`. There
         * is one door now and both callers go through it, so the two can no longer disagree.
         */
        private readonly text: TextProjectionService,
        private readonly log: Logger,
        /** Which types title a row with the opening of its text (the manifest's `titleIsExcerpt`). */
        private readonly types: Pick<ContainerTypeRegistry, "knownTypes">
    ) {}

    /** Subscribes to the settle hook and registers the indexing job. Returns the unsubscribe. */
    start(): () => void {
        this.jobs.register("index", async ({ containerId }) => {
            await this.index(containerId);
            // The sweep rides along with every index rather than on a timer of its own, because the
            // one thing that reliably happens in a live instance is that somebody edits something.
            // See {@link sweep} for what it is compensating for.
            await this.sweep();
        });

        const stopSettle = this.crdt.onSettled(async ({ containerId, kind }) => {
            if (kind !== "content") {
                // The tree document describes the hierarchy; nothing in it is indexed text.
                return;
            }
            await this.schedule(containerId);
        });

        /**
         * The other half, added in Milestone 5 when `ContainerService` grew a listener list: a title
         * is indexed text too, and a rename settles no CRDT. Before this, a renamed container was only
         * matchable by its new name once the bounded {@link sweep} happened to reach it.
         *
         * **`created` belongs here too, and was missing** (2026-08-19). A new container has a title,
         * which is the whole of what is indexed for most types, and nothing else was ever going to
         * announce it: no CRDT settles when a folder is made, and no change event followed. So a
         * folder somebody had just made was findable only once the bounded {@link sweep} happened to
         * reach it — which happens on the back of somebody *else's* edit, so it was quick on a busy
         * instance and indefinite on a quiet one. That is also why it read as a flaky end-to-end test
         * rather than as the bug it is: the suite is a busy instance.
         *
         * A deletion needs no entry here — the row goes with the container through its foreign key,
         * and a *soft* delete is what the sweep is still for.
         */
        const stopChanges = this.containers.onChange((event) => {
            if (
                event.change === "created" ||
                event.change === "updated" ||
                event.change === "moved" ||
                event.change === "restored"
            ) {
                void this.schedule(event.containerId);
            }
        });

        return () => {
            stopSettle();
            stopChanges();
        };
    }

    /**
     * One page of hits for a person: the ranked, ACL-filtered scan, a spelling correction only when
     * the text found nothing, and the details of the page that survives.
     */
    async search(userId: string, query: SearchQuery): Promise<SearchResponse> {
        // Parsed rather than trusted: the route has already validated its querystring, but the agent
        // will call this directly, and the defaults for `limit` and `offset` live in the schema.
        const { q, type, container, from, to, createdFrom, createdTo, limit, offset } = searchQuerySchema.parse(query);

        const words = q.trim();
        const dated = from !== undefined || to !== undefined || createdFrom !== undefined || createdTo !== undefined;
        const filtered = type.length > 0 || container !== undefined || dated;
        if (words === "" && !filtered) {
            // Neither words nor filters is not a question. Answering it with "everything you can read,
            // newest first" would make an empty search box the most expensive query in the instance.
            return { hits: [], hasMore: false };
        }

        const { filters, subtree } = await this.searchFilters({ type, container, from, to, createdFrom, createdTo });

        // Which word is still being typed, and what to fall back to if the strict answer is empty.
        const parsed = parseSearchWords(words);

        // A chat message's title is its first line, not a name, and is ranked as the text it is
        // (`titleIsExcerpt`): no name tier, no title weight, and no run of characters matched in it.
        const excerptTypes = await this.excerptTypes();
        const { matches, ranking } = matchAndRank(words);

        // The scan. Ranked ids only — `ts_headline` is expensive and is worth running exactly on the
        // page that survives, and the ACL filter needs nothing but the ids.
        const needed = offset + limit + 1;
        const batch = Math.min(Math.max(needed * 2, 64), maxScanBatch);
        const context: ScanContext = { userId, words, excerptTypes, subtree, filters, matches, ranking, needed, batch };
        const { result, corrected, tsq } = await this.scanWithCorrection(context, parsed);
        const { readableIds, exhausted } = result;

        const page = readableIds.slice(offset, offset + limit + 1);
        const pageIds = page.slice(0, limit);
        // Either another readable hit is already in hand, or the scan gave up with candidates left —
        // in which case saying "there may be more" is the honest answer, and the next page proves it.
        const hasMore = page.length > limit || (!exhausted && readableIds.length < needed);

        if (pageIds.length === 0) {
            return { hits: [], hasMore };
        }

        const hits = await this.assembleHits(userId, tsq, words !== "" && !corrected, pageIds, excerptTypes);
        return { hits, hasMore };
    }

    /** The type, date and subtree conditions of a search, as `and …` fragments for the scan's `where`. */
    private async searchFilters(query: {
        type: readonly string[];
        container?: string;
        from?: string;
        to?: string;
        createdFrom?: string;
        createdTo?: string;
    }): Promise<{ filters: SQL[]; subtree: { cte?: SQL; filter: SQL } | undefined }> {
        const { type, container, from, to, createdFrom, createdTo } = query;
        const filters: SQL[] = [];
        if (type.length > 0) {
            filters.push(
                sql`and sd.type in (${sql.join(
                    type.map((value) => sql`${value}`),
                    sql`, `
                )})`
            );
        }
        // Cast rather than bound as a Date: `execute` goes through postgres.js's `unsafe`, which
        // serialises parameters as text and refuses a Date outright. The DTO has already established
        // that these are ISO timestamps.
        // **The shown dates, never the row's own** (ADR 0184): a question about when something
        // changed is a question about the thing, and for anything mirrored the row's timestamp is the
        // minute a sync pass happened to write it.
        if (from) {
            filters.push(sql`and sd.shown_updated_at >= ${from}::timestamptz`);
        }
        if (to) {
            filters.push(sql`and sd.shown_updated_at <= ${to}::timestamptz`);
        }
        if (createdFrom) {
            filters.push(sql`and sd.shown_created_at >= ${createdFrom}::timestamptz`);
        }
        if (createdTo) {
            filters.push(sql`and sd.shown_created_at <= ${createdTo}::timestamptz`);
        }
        const subtree = container ? await this.subtreeFilter(container) : undefined;
        if (subtree) {
            filters.push(subtree.filter);
        }
        return { filters, subtree };
    }

    /**
     * The text answer, and — **only when there is none at all** — what the reader might have meant.
     *
     * The order is the decision, not an optimisation. A correction is a guess about somebody's
     * spelling, and a guess has no business displacing or diluting an answer: where the text query
     * has hits it is the whole answer and the second query is never run. Where it has none, the
     * alternative to the guess is an empty list.
     *
     * `corrected` is carried out of here because the snippet depends on it. Nothing in a fuzzy
     * hit's *body* matched, so `ts_headline` would have nothing to mark and would hand back the
     * head of the body dressed as a match — which is the same problem a wordless search has, and
     * gets the same answer.
     */
    private async scanWithCorrection(
        context: ScanContext,
        parsed: SearchWords
    ): Promise<{ result: { readableIds: string[]; exhausted: boolean }; corrected: boolean; tsq: SQL }> {
        const tsq = tsQueryFor(parsed);
        let result = await this.scanIndex(context, tsq);
        let corrected = false;
        const needle = fuzzyCandidate(context.words);
        if (result.readableIds.length === 0 && needle !== "") {
            const second = await this.scanIndex(context, tsq, needle);
            if (second.readableIds.length > 0) {
                result = second;
                corrected = true;
            }
        }
        return { result, corrected, tsq };
    }

    /**
     * One pass over the index: either the text query, or the spelling correction (ADR 0066).
     *
     * They differ in what they match on and what they rank by and in nothing else — same filters,
     * same ACL rounds, same trash rule — so they are one scan with two `where`s rather than two
     * scans that have to be kept in step.
     */
    private async scanIndex(
        context: ScanContext,
        tsq: SQL,
        fuzzy?: string
    ): Promise<{ readableIds: string[]; exhausted: boolean }> {
        const { userId, words, excerptTypes, subtree, filters, matches, ranking, needed, batch } = context;
        // `recursive` is a property of the WITH list, not of any one CTE, so the keyword is
        // harmless when the subtree walk is absent — which it is for a root scope and for none.
        const tsquery = sql`query as (select ${tsq} as tsq, lower(${words}::text) as needle, ${userId}::uuid as searcher, ${excerptTypes} as excerpt_types)`;
        const prelude = sql`with recursive ${subtree?.cte ? sql`${subtree.cte}, ${tsquery}` : tsquery}`;
        const readableIds: string[] = [];
        let scanned = 0;
        let exhausted = false;
        const alike = fuzzy === undefined ? undefined : similarityTo(fuzzy);
        const where = alike ? sql`${alike} >= ${fuzzyThreshold}` : matches;
        // Ranked by how close the title is, not by `ts_rank_cd`: nothing matched the text, so
        // there is no cover density to measure and the whole claim being made is about the title.
        const order = alike ? sql`${alike} desc, sd.shown_updated_at desc, sd.container_id desc` : ranking;

        for (let round = 0; round < maxScanRounds && readableIds.length < needed && !exhausted; round += 1) {
            const candidates = await this.db.execute<CandidateRow>(sql`
                ${prelude}
                select sd.container_id as container_id
                from ${searchDocuments} sd
                join ${containers} c on c.id = sd.container_id
                cross join query
                cross join lateral (
                    select exists (
                        select 1 from ${containers} r where r.id = sd.root_id and r.owner_id = query.searcher
                    ) as owned
                ) owner
                where ${where}
                    -- A container in the trash keeps its row until a sweep notices; hiding it here
                    -- as well means the trash never leaks into a result set even for that window.
                    and c.deleted_at is null
                    ${sql.join(filters, sql` `)}
                order by ${order}
                limit ${batch} offset ${scanned}
            `);
            scanned += candidates.length;
            exhausted = candidates.length < batch;

            // One ACL query per round, never one per hit: `filterReadable` resolves the whole
            // batch in a single recursive walk, with the guard every read applies.
            const readable = await this.acl.filterReadable(
                userId,
                candidates.map((row) => row.container_id)
            );
            for (const row of candidates) {
                if (readable.has(row.container_id)) {
                    readableIds.push(row.container_id);
                }
            }
        }
        return { readableIds, exhausted };
    }

    /** The page's detail rows and paths, as hits in the scan's order. */
    private async assembleHits(
        userId: string,
        tsq: SQL,
        hasWords: boolean,
        pageIds: readonly string[],
        excerptTypes: SQL
    ): Promise<SearchHit[]> {
        const [rows, paths] = await Promise.all([
            this.hitRows(tsq, hasWords, pageIds, excerptTypes),
            this.paths(userId, pageIds)
        ]);
        const byId = new Map(rows.map((row) => [row.container_id, row]));

        // Rebuilt in the scan's order: the detail query has no reason to preserve the ranking, and
        // re-sorting it here would be a second ordering to keep in step with the first.
        const hits: SearchHit[] = [];
        for (const id of pageIds) {
            const row = byId.get(id);
            if (!row) {
                // Deleted between the scan and the detail query. Dropping it silently is right: the
                // alternative is a hit that 404s the moment it is clicked.
                continue;
            }
            hits.push(searchHitFromRow(row, paths));
        }
        return hits;
    }

    /** Recomputes one container's index row. Safe to run again at any time. */
    async index(containerId: string): Promise<void> {
        const [row] = await this.db
            .select({
                id: containers.id,
                type: containers.type,
                title: containers.title,
                rootId: containers.rootId,
                createdAt: containers.createdAt,
                updatedAt: containers.updatedAt,
                // The same instant at the column's own precision; see `updatedAt` in the row below.
                updatedAtExact: sql<string>`${containers.updatedAt}::text`,
                sourceCreatedAt: containers.sourceCreatedAt,
                sourceUpdatedAt: containers.sourceUpdatedAt,
                deletedAt: containers.deletedAt
            })
            .from(containers)
            .where(eq(containers.id, containerId))
            .limit(1);

        if (!row || row.deletedAt || row.type === linkType || derivedTypes.includes(row.type)) {
            // A container in the trash is not findable. It is not gone either, so the row comes back
            // the moment it is restored and reindexed rather than being some third state in here.
            //
            // A **link** is never findable: it has no title and no content of its own, and the thing
            // it points at is indexed under its own name. Two hits for one container, one of which
            // opens the same view, is a worse result list.
            //
            // A **section** (ADR 0011) is out for exactly the same reason, one level in: its words
            // are its document's words, so indexing it would answer every search about a page with
            // the page *and* the heading the phrase happened to fall under. The document is the
            // findable thing; the outline is how you move around inside it once you are there.
            //
            // A **code block** (ADR 0084) is the same argument again, and the ratio is worse: a page
            // of examples would answer a search for a symbol once as itself and once per fence that
            // mentions it. The document plugin's own `search` walks a page's blocks and names the one
            // that matched, which is the answer this would only be an approximation of.

            await this.db.delete(searchDocuments).where(eq(searchDocuments.containerId, containerId));
            return;
        }

        // The index must be authoritative, so it reads the document rather than a copy of it. An
        // instance's loaded CRDT is kept in step by the sync bus, and this job runs precisely when
        // something may have been missed — including on an instance that has never had this container
        // open. Without this the sweep can rewrite a good row from a stale cache and stamp it with a
        // timestamp that says it is current, which is a wrong answer nothing goes back to fix.
        await this.crdt.catchUp(row.id, "content").catch((error: unknown) => {
            this.log.debug({ err: error, containerId: row.id }, "could not catch up before indexing");
        });
        const body = await this.body(row.id, row.type);
        if (body === undefined) {
            // Nothing could be derived, so nothing is written. The row keeps whatever it had and
            // keeps its old timestamp, which is what makes the sweep come back to it — the whole
            // point of leaving it alone rather than replacing it with a plausible blank.
            return;
        }
        await this.writeIndexRow(row, body);
    }

    /**
     * Upserts one container's `search_document` row with this body, then refreshes its path — and,
     * when its name or place changed, the paths of everything beneath it.
     */
    private async writeIndexRow(row: IndexedContainer, body: string): Promise<void> {
        const [before] = await this.db
            .select({ title: searchDocuments.title, path: searchDocuments.path })
            .from(searchDocuments)
            .where(eq(searchDocuments.containerId, row.id))
            .limit(1);
        const values = {
            containerId: row.id,
            rootId: row.rootId,
            type: row.type,
            title: row.title,
            body,
            // The container's own timestamp, not `now()`: it is what makes a row detectably stale
            // after a rename (see {@link sweep}), and that is now the whole of its job.
            //
            // **Copied in SQL, not through a `Date`** (2026-10-27). The column holds microseconds and
            // a `Date` holds milliseconds, so a container whose `updated_at` came from `now()` — every
            // insert that takes the default, every trash and restore — was written back up to 999µs
            // early and `sd.updated_at < c.updated_at` stayed true for ever. The sweep reindexed the
            // twenty newest of them on every index job, and never reached anything stale behind them.
            updatedAt: sql`${row.updatedAtExact}::timestamptz`,
            // What every date filter and the wordless ranking compare against: the source's dates
            // where this container is mirrored from one, ours otherwise (ADR 0184). Resolved here so
            // that the two databases that answer a search — Postgres and the copy's PGlite — compare
            // a column and not an expression each has to spell the same way.
            shownCreatedAt: shownCreatedAt(row),
            shownUpdatedAt: shownUpdatedAt(row)
        };
        await this.db
            .insert(searchDocuments)
            .values(values)
            .onConflictDoUpdate({ target: searchDocuments.containerId, set: values });
        await this.refreshPaths([row.id], false);

        /*
         * Everything beneath a container whose name or place changed has a stale path. Only then:
         * a mirror rewrites a room's unread count far more often than anybody renames it, and walking
         * eight thousand messages for each of those writes would be the index's whole budget.
         */
        const [after] = await this.db
            .select({ path: searchDocuments.path })
            .from(searchDocuments)
            .where(eq(searchDocuments.containerId, row.id))
            .limit(1);
        if (before && (before.title !== row.title || before.path !== after?.path)) {
            await this.refreshPaths([row.id], true);
        }
    }

    /** `search_document.path` for these containers, and everything beneath them with `descendants`. */
    private async refreshPaths(ids: readonly string[], descendants: boolean): Promise<void> {
        const idArray = sql`array[${sql.join(
            ids.map((id) => sql`${id}::uuid`),
            sql`, `
        )}]::uuid[]`;
        // The shared text with its one placeholder replaced by the bound array, as `bound` does for text.
        const [head, tail] = refreshPathsSql("\u0000", descendants).split("\u0000");
        await this.db.execute(sql`${sql.raw(head ?? "")}${idArray}${sql.raw(tail ?? "")}`);
    }

    /** Queues a reindex, debounced by container id. */
    async schedule(containerId: string): Promise<void> {
        await this.jobs.enqueue("index", { containerId }, { key: containerId, delay: indexDelay });
    }

    // --- internals ---------------------------------------------------------------------------------

    /**
     * The indexable text of one container. `title` is indexed for every type, so a directory or a
     * diagram is still findable by name; only the body needs the layout to be known.
     *
     * **The markdown branch tests the CRDT layout, not the type** (2026-08-19). It tested the type
     * until now, and `document` is one of six types that declare `document@1`: a mirrored mail, a
     * wiki page, a RocketChat message and both kinds of draft are markdown the platform wrote or can
     * read, and all five were indexed by their titles. `docs/STATUS.md` claimed a mail body was
     * findable the moment it landed; it has not been. This is the line that makes it true, and it
     * needs no knowledge here that mail exists — which is the point of keying on the layout.
     *
     * Everything whose layout the platform does **not** own is still the title alone, and stays that
     * way until ADR 0036's projection door asks the owning plugin's service.
     */
    private async body(containerId: string, type: string): Promise<string | undefined> {
        try {
            const projection = await this.text.projectForIndex(containerId);
            if (projection.source === "unknown") {
                // Not "no body" — *no answer*. Returning "" here would write a title-only row and
                // stamp it with the container's current timestamp, so it would look fresh and nothing
                // would ever go back to it. `undefined` leaves the row exactly as it was.
                this.log.debug({ containerId, type }, "no projection: this instance does not know the type");
                return undefined;
            }
            // Two of the six sources are deliberately not indexed, for the reason {@link index}
            // already gives about links and sections: a hit that is really a hit on something else.
            //
            // A **title** is already `search_document.title`, matched and ranked; storing it again
            // as the body would double a container's own name in every ranking it appears in.
            //
            // A **listing** is the titles of other containers, each of which is indexed under itself.
            // Indexing it here would mean every search for a page also returned the folder it is in,
            // the account above that, and the mailbox above that — one query, four rows, one answer.
            return projection.source === "title" || projection.source === "children" ? "" : projection.text;
        } catch (error) {
            // An index row with a title and no body beats no index row at all, and beats a job that
            // retries forever because one PDF cannot be parsed or one plugin service is down. The
            // next settle tries again; the sweep reaches it eventually either way.
            this.log.warn({ err: error, containerId, type }, "could not derive a body for the index");
            return undefined;
        }
    }

    /**
     * Repairs rows the settle hook cannot see, bounded to {@link sweepBatch} containers per run.
     *
     * Renames and moves are *notified* since Milestone 5 (see {@link start}), so this is no longer
     * how a new title becomes findable. What is left for it is everything no hook can announce:
     *
     * - a **soft delete**, which is an update to `container` that must remove the row rather than
     *   refresh it, and which the foreign key does not cascade because nothing was actually deleted;
     * - rows lost to a crash between the commit and the job, or to a period when this process was not
     *   running while another one was;
     * - containers that predate the index entirely.
     *
     * So staleness is *also* detected, not only notified: `search_document.updated_at` is written as
     * the container's own `updated_at`, which means a container whose row is older than it is — or
     * which has no row at all — is one left join away. The sweep rides along with every index job,
     * bounded, because the one thing that reliably happens in a live instance is that somebody edits
     * something.
     */
    private async sweep(): Promise<void> {
        // Containers that went to the trash since the last sweep. Nothing else removes their rows,
        // because a soft delete is an update to `container` and the cascade only fires on a hard one.
        await this.db.execute(sql`
            delete from ${searchDocuments} sd
            using ${containers} c
            where c.id = sd.container_id and c.deleted_at is not null
        `);

        const stale = await this.db.execute<{ id: string }>(sql`
            select c.id as id
            from ${containers} c
            left join ${searchDocuments} sd on sd.container_id = c.id
            where c.deleted_at is null
              -- The types the indexer refuses (see index()). Without this they are permanently
              -- stale: they have no row, they never get one, and being the newest thing in the
              -- instance they come back at the front of every sweep — twenty slots per run spent
              -- re-deciding not to index them, and the genuinely stale rows behind them never
              -- reached. It went unnoticed while a link was the only such type, because links are
              -- rare; sections are not, and one document with an outline starves the sweep outright.
              and c.type not in (${linkType}, ${sectionType}, ${codeType})
              and (sd.container_id is null or sd.updated_at < c.updated_at)
            -- Most recently changed first: the rename somebody is waiting to find is newer than the
            -- backlog of containers that predate the index.
            order by c.updated_at desc
            limit ${sweepBatch}
        `);

        for (const row of stale) {
            try {
                await this.index(row.id);
            } catch (error) {
                // One unindexable container must not stop the sweep from repairing the other 19.
                this.log.warn({ err: error, containerId: row.id }, "sweep failed to index a container");
            }
        }
    }

    /**
     * The subtree filter (`?container=`): the named container and everything beneath it. A root is a
     * special case worth taking — `search_document.root_id` is denormalised precisely so that the
     * commonest scope, "inside this workspace", is a column comparison instead of a walk.
     */
    private async subtreeFilter(containerId: string): Promise<{ cte?: SQL; filter: SQL }> {
        const [row] = await this.db
            .select({ rootId: containers.rootId })
            .from(containers)
            .where(eq(containers.id, containerId))
            .limit(1);
        if (!row) {
            // A scope that names nothing matches nothing, rather than quietly searching everything.
            return { filter: sql`and false` };
        }
        if (row.rootId === containerId) {
            return { filter: sql`and sd.root_id = ${containerId}::uuid` };
        }
        return {
            cte: sql`
                subtree as (
                    select c.id from ${containers} c where c.id = ${containerId}::uuid
                    -- union, not union all, so a cycle in parent_id ends the walk (review M3).
                    union
                    select child.id from ${containers} child join subtree on child.parent_id = subtree.id
                )
            `,
            filter: sql`and sd.container_id in (select id from subtree)`
        };
    }

    /** The types whose title is the opening of their text, as a `text[]` for the `query` CTE. */
    private async excerptTypes(): Promise<SQL> {
        const types = (await this.types.knownTypes()).filter((type) => type.titleIsExcerpt).map((type) => type.type);
        return types.length === 0
            ? sql`array[]::text[]`
            : sql`array[${sql.join(
                  types.map((type) => sql`${type}`),
                  sql`, `
              )}]::text[]`;
    }

    /**
     * Title, icon, rank and snippet for one page of hits — one query, and the only `ts_headline`.
     *
     * Takes the **tsquery that matched** rather than the words, because the two are no longer the same
     * thing: a page found by the relaxed second attempt has to be highlighted and ranked by that
     * query, or the marks land on words the reader never typed and the order is another query's.
     */
    private async hitRows(tsq: SQL, hasWords: boolean, ids: readonly string[], excerptTypes: SQL): Promise<HitRow[]> {
        // With no words, `ts_headline` has nothing to highlight and would hand back the head of the
        // body dressed as a match. The opening of the text is still the most useful thing to show, so
        // it is taken plainly — escaped exactly as the highlighted one is, since the client renders a
        // snippet as markup either way.
        const snippet = sql.raw(snippetSql(escapeHtmlSql("sd.body"), "query.tsq", hasWords));
        const rank = hasWords
            ? sql.raw(rankSql("sd.tsv", "query.tsq", excerptTitleSql("sd.type", "query.excerpt_types")))
            : sql`0`;
        const idList = sql.join(
            ids.map((id) => sql`${id}::uuid`),
            sql`, `
        );
        const rows = await this.db.execute<HitRow>(sql`
            with query as (select ${tsq} as tsq, ${excerptTypes} as excerpt_types)
            select
                sd.container_id as container_id,
                sd.type as type,
                -- The container's title rather than the indexed copy: a rename shows up in the result
                -- list at once even though it only becomes *matchable* at the next sweep.
                c.title as title,
                c.icon as icon,
                -- The container's dates rather than the indexed copy's, for the reason its title is
                -- read live: a mirror that has just learnt a message was edited upstream shows the
                -- new date at once, and only becomes *matchable* under it at the next index.
                coalesce(c.source_updated_at, c.source_created_at, c.updated_at) as updated_at,
                coalesce(c.source_created_at, c.created_at) as created_at,
                ${rank} as rank,
                ${snippet} as snippet
            from ${searchDocuments} sd
            join ${containers} c on c.id = sd.container_id
            cross join query
            where sd.container_id in (${idList})
        `);
        return [...rows];
    }

    /**
     * The ancestor chain of every hit on the page, root first, in one query. The hit itself is not in
     * its own path: the UI already has the title, and what it is missing is where the thing lives.
     *
     * **Trimmed to what the searcher may read.** A hit is frequently a container shared out of the
     * middle of somebody else's tree — that is what the sharing dialog is for — and the folders above
     * it were not shared with anybody. Their names are often the most telling thing in the system, so
     * the chain is cut at the highest ancestor this user can actually open and the rest is not sent.
     *
     * The cut is a suffix rather than a filter because permission is inherited downwards: if a chain
     * is readable at some level it is readable at every level below, so the readable part of a path is
     * always the end of it nearest the hit. Walking up until the first refusal is therefore the whole
     * rule, and a breadcrumb that starts partway down is the honest picture of what this reader knows.
     */
    private async paths(
        userId: string,
        ids: readonly string[]
    ): Promise<Map<string, { id: string; title: string; type: string }[]>> {
        const idList = sql.join(
            ids.map((id) => sql`${id}::uuid`),
            sql`, `
        );
        const rows = await this.db.execute<PathRow>(sql`
            with recursive up as (
                select c.id as origin, c.id, c.parent_id, c.title, c.type, 0 as depth
                from ${containers} c
                where c.id in (${idList})
                union all
                select up.origin, parent.id, parent.parent_id, parent.title, parent.type, up.depth + 1
                from ${containers} parent
                join up on parent.id = up.parent_id
                where up.depth + 1 < ${maxTreeDepth}
            )
            select origin, id, title, type, depth from up where depth > 0 order by origin, depth desc
        `);

        const paths = groupSearchPaths(rows);

        // One walk for every ancestor of every hit on the page, through the same guard everything
        // else reads through.
        const ancestors = [...new Set([...paths.values()].flat().map((entry) => entry.id))];
        const readable = await this.acl.filterReadable(userId, ancestors);
        for (const [origin, path] of paths) {
            let cut = path.length;
            while (cut > 0 && readable.has(path[cut - 1]!.id)) {
                cut -= 1;
            }
            paths.set(origin, path.slice(cut));
        }
        return paths;
    }
}
