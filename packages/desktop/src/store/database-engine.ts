import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { fuzzyExtensionSql, fuzzyIndexSql, refreshPathsSql, searchVectorSql } from "@note/search-sql";
import { SealedFilesystem, sealedDatabaseExists } from "./sealed-fs.js";
import { readWarmList, warm, writeWarmList } from "./warm.js";
import type { Warming } from "./warm.js";
import { copyRows, majorOf, previousEngine, previousMajor } from "./engine-move.js";
import type { Sealer } from "./crypto.js";
import type { Logger } from "../logger.js";

/**
 * The local copy's **database** (ADR 0041, and the reads it answers, ADR 0135):
 * Postgres, compiled to WebAssembly, reading and writing a directory whose every block is sealed.
 *
 * ### Why this exists at all
 *
 * [ADR 0041](../../../../docs/adr/0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md) chose a sealed cache of *responses*, and
 * one paragraph in it decided everything downstream: every SQLite binding but `node:sqlite` is a
 * native module, a native module in Electron must be rebuilt per ABI and per platform, and the
 * Windows build runs on Linux. That ruled out SQLCipher, which forced per-value encryption, which
 * made a full-text index unwritable — an index over sealed text is not an index — which is why
 * [ADR 0041](../../../../docs/adr/0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md) built one in memory
 * on the first search of every launch and threw it away with the process.
 *
 * PGlite has no ABI, no `node-gyp` and no per-platform rebuild, so that whole chain comes apart. The
 * copy can be a real database again, and the questions the first offline search declined — a subtree filter, a date
 * range, paging that works — become `where` clauses.
 *
 * ### What is in it, and the rule that keeps it honest
 *
 * **Projections of answers the server gave, and never derived authority.** There is no local ACL, no
 * local container service and no locally computed permission. A row exists here because the server
 * sent it to this account, which is why a table of them can implement no rules and disagree with
 * nothing. The moment something in here starts *deciding* rather than *remembering*, this is a second
 * platform and the two will drift.
 *
 * ### Why a directory, and not the sealed dump it used to be
 *
 * Until ADR 0041 this ran on `memoryfs` and was written out as one sealed, gzipped file every thirty
 * seconds. That shape had three costs and all of them grew with the copy: the whole datadir sat in
 * the WebAssembly heap, so memory tracked the size of the instance rather than what was being looked
 * at; a checkpoint re-encrypted and rewrote the **entire** database because one row had arrived; and
 * the heap tops out at two gigabytes, which a copy of a large instance simply cannot fit in.
 *
 * Measured at a hundred thousand containers: 415 MB of heap held for the life of the process, and a
 * checkpoint of 940 ms and 13 MB written for a single changed row. On {@link SealedFilesystem} the
 * same database is 356 MB **on disk**, opens in half a second, and a changed row costs a page.
 *
 * What was given up with the dump is the one-file backup it accidentally was. Nothing depended on
 * that — `Snapshots` writes the copy out properly, from the store and the documents — and what
 * replaces it is ordinary Postgres durability: the WAL, written as it goes.
 *
 * It is still a **cache**, and nothing of record may live here: `fsync` is off in PGlite, so a crash
 * costs whatever the operating system had not flushed, and the answer to that is a rebuild.
 */

/**
 * Bumped whenever the shape below changes.
 *
 * A dump written by an older version is **discarded**, not migrated. Migrations are for data you
 * cannot recreate; every row here can be harvested again from the response cache in the time it takes
 * to walk it, and a migration path for a cache is a second schema history to keep correct for no gain.
 */
/**
 * Bumped to 4 by the trigram index (ADR 0066): a checkpoint written by version 3 has no `pg_trgm` in
 * it, so the correction pass would raise rather than answer. A mismatch throws the dump away and
 * rebuilds, which is what this number is for.
 *
 * Bumped to 5 when the projection became the **read** surface and not only the searchable one: a
 * version-4 checkpoint holds seven of a container's columns, which is enough to find a row and not
 * enough to answer with it.
 */
export const schemaVersion = 6;

/**
 * Tables added **without** bumping {@link schemaVersion}, run on every open, a checkpoint included.
 *
 * A bump discards the checkpoint and rebuilds from the response cache, and since ADR 0103 that is no
 * longer a rebuild: the push writes rows straight into this database and never into the cache, and
 * the push's watermark lives in the store, so a copy filled over the socket would come back empty and
 * never be sent its rows again. So a new table that starts empty and means "not known yet" when it is
 * empty is added here, idempotently, and the checkpoint is kept.
 *
 * `container_blob_listed` is which containers' blob listings this machine has actually been given
 * (ADR 0103). `container_blob` has no row for a container that references nothing, so without this
 * "no files" and "never told" were the same empty result — and the model answered `[]` for both.
 *
 * **Run last, in both paths.** A statement here may reach a table the schema creates — the source
 * dates below alter two of them — so this goes at the *end* of the schema string as well as being
 * executed on its own against a checkpoint that is already open.
 */
const additions = `
create table if not exists container_blob_listed (container_id uuid primary key);

-- The source's dates, and the copy's resolved answer (ADR 0184). Columns rather than a new schema
-- version for the reason stated above: a bump throws the checkpoint away, and these start empty
-- meaning "not known yet", which is exactly what a container that has never been re-sent should say.
alter table container add column if not exists source_created_at timestamptz;
alter table container add column if not exists source_updated_at timestamptz;
-- The row's place on the instance's clock (2026-12-14), so an older row arriving after a newer one is
-- refused (projection/writes.ts). Empty until a row is sent again, which reads as "take the next one".
alter table container add column if not exists rev bigint;
-- A level's page in its own order, without sorting the level (2026-11-21): what the server's
-- container_parent_sort_idx is for. A chat room's newest fifty, its drafts and a mail folder by date
-- read the whole room or folder without them, which is 0.5 s a listing on a phone after waking.
-- Here and not in the schema: an open copy runs only these, and built once they cost nothing.
create index if not exists container_parent_sort_idx on container (parent_id, sort_key, id)
    where complete and deleted_at is null;
create index if not exists container_parent_type_idx on container (parent_id, type, sort_key, id)
    where complete and deleted_at is null;
create index if not exists container_parent_shown_idx
    on container (parent_id, (coalesce(source_updated_at, source_created_at, updated_at)), id)
    where complete and deleted_at is null;
alter table search_document add column if not exists shown_created_at timestamptz;
alter table search_document add column if not exists shown_updated_at timestamptz;
create index if not exists search_document_shown_updated_idx on search_document (shown_updated_at);
create index if not exists search_document_shown_created_idx on search_document (shown_created_at);

-- Filled once, for the rows a copy already holds: the same expression the platform's own index uses,
-- so a date filter answers the same offline as online without waiting for every row to be re-sent.
-- The second statement is for an indexed body whose container row this machine has never been given,
-- which is a real state here and not on the server (see "No foreign key between them" below).
--
-- **Once, and \`meta\` remembers it.** These ran on every open, and an open is on the launch path. Nothing
-- here ever vacuums, so the index on \`shown_updated_at\` keeps an entry for every row version the
-- column has ever had a null in — and "where it is null" rechecked each of those heap pages, launch
-- after launch, to find nothing: 10.5 MB of a 26,000-row copy's 22 MB table, read and unsealed before
-- the database could answer. Every write since writes the dates itself (\`projection.ts\`).
do $$
begin
    if not exists (select 1 from meta where key = 'shown_dates' and value = 'filled') then
        update search_document sd
           set shown_created_at = coalesce(c.source_created_at, c.created_at),
               shown_updated_at = coalesce(c.source_updated_at, c.source_created_at, c.updated_at)
          from container c
         where c.id = sd.container_id and sd.shown_updated_at is null;
        update search_document set shown_created_at = updated_at, shown_updated_at = updated_at
         where shown_updated_at is null;
        insert into meta (key, value) values ('shown_dates', 'filled')
            on conflict (key) do update set value = excluded.value;
    end if;
end
$$;

-- The names of the folders above a row, searchable (\`searchVectorSql\` in @note/search-sql). The vector
-- is a generated column, and a generated column's expression cannot be altered — so it is dropped and
-- made again, once, and \`meta\` remembers that it was. The paths are filled in between, so the table is
-- rewritten for the paths and once more for the vector, not a third time for a vector about to go.
alter table search_document add column if not exists path text not null default '';
do $$
begin
    if not exists (select 1 from meta where key = 'search_vector' and value = 'path') then
        drop index if exists search_document_tsv_idx;
        alter table search_document drop column tsv;
        ${refreshPathsSql("array(select container_id from search_document)", false)};
        alter table search_document add column tsv tsvector generated always as (${searchVectorSql()}) stored;
        create index search_document_tsv_idx on search_document using gin (tsv);
        insert into meta (key, value) values ('search_vector', 'path')
            on conflict (key) do update set value = excluded.value;
    end if;
end
$$;

-- What a folder's filter matches, for the types that declare more than a title: the platform's
-- \`filter_text\` (its migration \`0010_container_filter_text.sql\` has the reasoning), maintained here by
-- the same triggers so the copy filters a folder of mail as fast offline as the server does online.
-- \`container_filter_field\` is filled by \`ContainerModel\` from the held type listing. Two differences
-- from the server, both because this is a copy: \`config\` is text, so it is read as JSON here; and a
-- link can arrive before its target, so a target hands its text to its links on insert too.
alter table container add column if not exists filter_text text;
create table if not exists container_filter_field (type text primary key, paths text[] not null);
create index if not exists container_filter_text_idx on container using gin (filter_text gin_trgm_ops)
    where filter_text is not null;
do $$
begin
    if not exists (select 1 from meta where key = 'filter_text' and value = '1') then
        create or replace function note_filter_text(row_type text, row_title text, row_config jsonb)
            returns text as $f$
            select concat_ws(E'\\n', variadic array_prepend(row_title, array(
                select case jsonb_typeof(v.value)
                           when 'string' then v.value #>> '{}'
                           when 'array' then (select string_agg(e #>> '{}', ' ') from jsonb_array_elements(v.value) e
                                               where jsonb_typeof(e) = 'string')
                       end
                  from unnest(f.paths) with ordinality as p(path, n)
                  cross join lateral (select row_config #> string_to_array(p.path, '.') as value) v
                 order by p.n)))
              from container_filter_field f
             where f.type = row_type
        $f$ language sql stable;

        create or replace function note_container_filter_text() returns trigger as $f$
        begin
            if new.link_to is not null then
                new.filter_text := (select filter_text from container where id = new.link_to);
            else
                new.filter_text := note_filter_text(new.type, new.title, new.config::jsonb);
            end if;
            return new;
        end;
        $f$ language plpgsql;
        drop trigger if exists container_filter_text on container;
        create trigger container_filter_text before insert or update of title, config, type, link_to, filter_text
            on container for each row execute function note_container_filter_text();

        create or replace function note_container_filter_text_links() returns trigger as $f$
        begin
            if tg_op = 'UPDATE' and old.filter_text is not distinct from new.filter_text then
                return null;
            end if;
            update container set filter_text = new.filter_text
             where link_to = new.id and filter_text is distinct from new.filter_text;
            return null;
        end;
        $f$ language plpgsql;
        drop trigger if exists container_filter_text_links on container;
        create trigger container_filter_text_links after insert or update on container
            for each row execute function note_container_filter_text_links();

        insert into meta (key, value) values ('filter_text', '1')
            on conflict (key) do update set value = excluded.value;
    end if;
end
$$;
`;

/**
 * The projection.
 *
 * `container` is the tree as far as this machine has seen it, which is what makes a subtree filter
 * answerable — a recursive walk down `parent_id`, the same shape the server's `subtreeFilter` uses.
 * There is no `root_id` here as there is on the server: `rootId` is not on the wire, so this side has
 * only parents to walk, and the walk answers the same question.
 *
 * `search_document` is what is searched. The `tsv` is a generated column built from
 * `@note/search-sql`, so the weighting is the platform's own and a container ranks the same whether
 * or not the network was up. The trigram index beside it is the same one the platform's migration
 * creates, out of the same helper, because a `gin_trgm_ops` index and a `gist_trgm_ops` one answer
 * the same query at very different speeds and neither errors.
 *
 * No foreign key between them. A body can arrive from the CRDT peer for a container no listing has
 * mentioned yet, and a projection that rejected it would be enforcing a rule — which is the one thing
 * this database is not allowed to do.
 *
 * ### `complete`, and why a row is not always a container
 *
 * `container` holds the whole DTO now, because it answers reads and not only searches. But rows reach
 * it from two kinds of place. A **listing** carries whole containers, exactly as the server composed
 * them. A search answer, an embed card and a plugin's own payload carry the same three fields under
 * the same names — an id, a type and a title — and nothing else, and those are the rows that made
 * offline search reach further than the pages anybody had opened.
 *
 * Both are worth keeping and only one may be answered *with*. `complete` is which: set when every
 * column came from a container the server described in full, and the condition on every read that
 * hands a DTO back. A partial row is findable and never served — the alternative is inventing a
 * `permission` and a `sortKey` for a container this machine has only ever seen mentioned, which is
 * the derived authority the section above forbids.
 *
 * `config` is **text**, not `jsonb`. `jsonb` normalises key order, and a plugin comparing the config
 * it wrote against the config it reads back is a mirror that never stops writing — which has happened
 * here once already, against the server's own column. The copy hands back the bytes it was given.
 *
 * ### `listed`, and the short listing it prevents
 *
 * A page of children is a page, and the copy is only ever as complete as the copy is — so a level
 * this machine walked halfway holds rows that are individually correct and, as a *listing*, a lie:
 * two hundred children where there are five hundred, ending in a `nextCursor` of null because the
 * table ran out rather than because the folder did. That reads as a folder somebody emptied.
 *
 * `listed` is set when a page arrives whose own `nextCursor` is null and which was not filtered by a
 * query — which is to say, when this machine has seen a level all the way to its end. A listing read
 * is answered only for a parent that carries it; anything else falls through to the honest 503 that
 * says the copy does not hold this yet.
 *
 * `container_text` is the server's own text projection (ADR 0036) — `{text, source, truncated}`, per
 * plugin, with a budget. Nothing on this machine can recompute it, which is why it is stored rather
 * than derived from the document the peer holds; the two are different answers to different
 * questions, and `search_document.body` is the third.
 */
export const schema = `
${fuzzyExtensionSql};

create table if not exists container (
    id uuid primary key,
    parent_id uuid,
    type text not null,
    plugin_id text not null default '',
    title text not null default '',
    icon text,
    color text,
    owner_id text,
    sort_key text not null default '',
    config text,
    link_to uuid,
    has_children boolean not null default false,
    permission text,
    complete boolean not null default false,
    listed boolean not null default false,
    created_at timestamptz not null default '-infinity',
    updated_at timestamptz not null default '-infinity',
    deleted_at timestamptz
);
create index if not exists container_parent_idx on container (parent_id);
create index if not exists container_link_idx on container (link_to);

create table if not exists container_text (
    container_id uuid primary key,
    text text not null default '',
    source text not null default 'unknown',
    truncated boolean not null default false
);

create table if not exists container_blob (
    container_id uuid not null,
    blob_id uuid not null,
    position integer not null,
    body text not null,
    primary key (container_id, blob_id)
);
create index if not exists container_blob_order_idx on container_blob (container_id, position);
create index if not exists container_blob_blob_idx on container_blob (blob_id);

create table if not exists search_document (
    container_id uuid primary key,
    type text not null,
    title text not null default '',
    body text not null default '',
    path text not null default '',
    tsv tsvector generated always as (${searchVectorSql()}) stored,
    updated_at timestamptz not null default '-infinity'
);
create index if not exists search_document_tsv_idx on search_document using gin (tsv);
${fuzzyIndexSql("search_document")};
create index if not exists search_document_type_idx on search_document (type);
create index if not exists search_document_updated_idx on search_document (updated_at);

create table if not exists meta (key text primary key, value text not null);

-- Last, because these reach tables the block above creates. See {@link additions}.
${additions}
`;

/**
 * What Postgres is told to keep in memory, which is now a **budget rather than a consequence**.
 *
 * On `memoryfs` these numbers meant nothing: the whole datadir was resident anyway, so the page cache
 * was a copy of something already in the heap. On a real filesystem `shared_buffers` is the memory
 * this process spends, and everything else is paged in and out as queries touch it — which is the
 * whole point of the move, so the number is set deliberately and small.
 *
 * 32 MB rather than PGlite's 128 MB default: measured, a database of twenty thousand containers opens
 * at 295 MB of resident memory against 428 MB, and search stays in single-digit milliseconds because
 * the working set of a search is the index, not the table. `max_connections` is 8 because there is
 * exactly one connection and the rest is per-backend bookkeeping.
 *
 * **This replaces the file rather than adding to it.** PGlite writes `postgresql.conf` out with these
 * lines and nothing else, so anything not named here is Postgres's compiled-in default — which is
 * what `initdb` would have written for most of them anyway.
 */
export const settings = [
    "shared_buffers = 32MB",
    "work_mem = 4MB",
    "maintenance_work_mem = 32MB",
    "max_connections = 8"
];

/**
 * Lets everything else this process is waiting on go first — once per statement.
 *
 * **PGlite never yields on its own**, and that is the reason this exists. A query runs Postgres to
 * completion inside WebAssembly, reads and writes its pages through {@link SealedFilesystem} with
 * synchronous file calls, and resolves a promise that is already settled — so a loop of `await`s over
 * a thousand statements is one unbroken run of microtasks, and nothing queued behind it is served
 * until the loop ends. Measured with a 5 ms timer beside it: applying 20,000 pushed rows was **one
 * stall of 579 ms**, and projecting the same rows the way the walk does was **one stall of 1.6 s** —
 * on this Linux box, before Windows puts a virus scanner under every page write.
 *
 * Nothing in that stall is idle work. It is the window's own requests to the loopback origin, the
 * IPC it is waiting on, the sync socket's frames and the heartbeat's timers — which is the frontend
 * "lagging horrendously" while a copy runs, and a pong the heartbeat then judges late.
 *
 * `setImmediate` rather than a zero timeout: it runs after the poll phase, so every socket and pipe
 * with something to say is read before the next statement, and it costs microseconds rather than the
 * millisecond clamp a timer has. The longest stall becomes the longest single statement.
 */
/**
 * How long after a write the database is checkpointed.
 *
 * **Postgres here never checkpoints on its own.** PGlite runs it as a single backend with no
 * checkpointer process, so `checkpoint_timeout` and `max_wal_size` are settings nothing acts on: the
 * write-ahead log grows for the whole life of the process and is replayed in full by the next launch
 * that follows anything but a clean close — a crash, a kill, an installer that would not wait, a quit
 * whose five-second hold ran out mid-shutdown. The shutdown checkpoint itself is that same backlog.
 *
 * Measured on this machine, 20,000 containers re-projected five times and the process then killed:
 * a 405 MB datadir, and the next open **2.1 s of one unbroken stall** reading 427 MB and writing
 * 201 MB — against 0.19 s after a clean close. On a Windows disk with a scanner under every write,
 * and a copy larger than twenty thousand, that is a window that does not appear for many seconds.
 * With a checkpoint after each burst: 212 MB, and 0.29 s to open after the same kill, at 50–150 ms
 * for each checkpoint.
 */
const checkpointAfterMs = 30_000;

/** Where a database that would not open is kept, beside `index.pgdata`. See `setAside`. */
const setAsideSuffix = ".unopened";

/**
 * The two names a move to the next PostgreSQL major version uses beside `index.pgdata`: the directory
 * being filled, and the one it replaced, kept until its replacement has opened. See `moveOn`.
 */
const movingSuffix = ".next";
const replacedSuffix = ".replaced";

/**
 * What a datadir looks like from outside, for the log line that says it would not open.
 *
 * Sizes and names only — they are in the clear on disk anyway (ADR 0041). A `postmaster.pid` means
 * the last session never shut down; a control file that is not 64 + 8228 bytes is a torn one; and the
 * WAL's size is how much replay a start had in front of it.
 */
function shapeOf(root: string): Record<string, unknown> {
    const size = (path: string): number | null => {
        try {
            return statSync(join(root, path)).size;
        } catch {
            return null;
        }
    };
    let files = 0;
    let bytes = 0;
    const walk = (at: string, depth: number): void => {
        for (const entry of readdirSync(at, { withFileTypes: true })) {
            if (entry.isDirectory()) {
                if (depth < 4) {
                    walk(join(at, entry.name), depth + 1);
                }
            } else {
                files += 1;
                bytes += statSync(join(at, entry.name)).size;
            }
        }
    };
    let wal: string[] = [];
    try {
        walk(root, 0);
        wal = readdirSync(join(root, "pg_wal")).filter((name) => /^[0-9A-F]{24}$/.test(name));
    } catch {
        // Whatever could be counted is still worth reporting.
    }
    return {
        files,
        bytes,
        control: size("global/pg_control"),
        version: size("PG_VERSION"),
        unclean: size("postmaster.pid") !== null,
        walSegments: wal.length,
        walBytes: wal.reduce((total, name) => total + (size(join("pg_wal", name)) ?? 0), 0)
    };
}

function countBlocks(read: Record<string, number[]>): number {
    return Object.values(read).reduce((total, blocks) => total + blocks.length, 0);
}

function turn(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
}

/** The copy's PGlite database (see above): opened over the sealed filesystem, written, cleared and closed. */
export class DatabaseEngine {
    private db: PGlite | undefined;
    /**
     * The opening, in flight.
     *
     * Every query waits on this rather than the launch waiting on it. Opening a database that is
     * already on disk is about half a second and a cold boot is a second and a bit, and neither is
     * time a window should spend not existing — nothing on the launch path searches, and the first
     * thing that does is a person pressing `Ctrl+F`.
     */
    private opening: Promise<{ loaded: boolean }> | undefined;
    /** The directory Postgres lives in, under the copy's own. */
    private readonly data: string;
    /** The sealed dump an installation before ADR 0041 left behind. Imported once, then deleted. */
    private readonly dump: string;
    /** Which blocks the last open read, for the next one to warm. See `warm.ts`. */
    private readonly warmList: string;

    /** The next checkpoint, armed by a write. See {@link checkpointAfterMs}. */
    private checkpointing: ReturnType<typeof setTimeout> | undefined;
    private readonly checkpointAfterMs: number;
    /**
     * Where a due checkpoint goes instead of running at once: the thread's background queue
     * (`database-worker.ts`). See {@link wrote}.
     */
    private readonly queueCheckpoint: (() => void) | undefined;

    constructor(
        directory: string,
        private readonly sealer: Sealer,
        private readonly log: Logger,
        options: { checkpointAfterMs?: number; queueCheckpoint?: () => void } = {}
    ) {
        this.checkpointAfterMs = options.checkpointAfterMs ?? checkpointAfterMs;
        this.queueCheckpoint = options.queueCheckpoint;
        this.data = join(directory, "index.pgdata");
        this.dump = join(directory, "index.pglite");
        this.warmList = join(directory, "index.warm");
    }

    /**
     * Brings the database up: what is on disk if it opens, an empty database if not.
     *
     * Returns a promise the caller need not await — every query awaits it internally. What it
     * resolves to is whether the database was **loaded**, which is the question the projection asks:
     * one that came back from disk already holds its rows, and one that did not needs the harvest run
     * over the response cache before anything can be found.
     */
    open(): Promise<{ loaded: boolean }> {
        this.opening ??= this.bringUp();
        return this.opening;
    }

    private async bringUp(): Promise<{ loaded: boolean }> {
        const started = Date.now();
        const details: Record<string, unknown> = {};
        const answer = await this.bringUpTimed(details);
        // At info: how long this took is the first question about a slow launch, and the answer
        // differs by seconds between a clean close and one that left a log to replay — which is what
        // `unclean` says, and `readyMs` against `additionsMs` says which half the time went to.
        this.log.info({ ms: Date.now() - started, loaded: answer.loaded, ...details }, "the local database is up");
        return answer;
    }

    private async bringUpTimed(details: Record<string, unknown>): Promise<{ loaded: boolean }> {
        this.finishInterruptedMove();
        const held = sealedDatabaseExists(this.data);
        const importing = !held && existsSync(this.dump);
        // Every checkpoint in the wild was dumped by the previous engine, like every directory it wrote.
        const previous = importing || (held && majorOf(new SealedFilesystem(this.data, this.sealer)) === previousMajor);
        if (held || importing) {
            let fs: SealedFilesystem | undefined;
            // Left behind by a Postgres that never shut down, so this open replays the log first.
            details.unclean = held && existsSync(join(this.data, "postmaster.pid"));
            /*
             * The blocks the last open read, read again now **in parallel** and thrown away (see
             * `warm.ts`). Postgres asks for its pages one synchronous read at a time and cannot be made
             * to ask for two at once; what can happen at once is the disk and the virus scanner meeting
             * each of those files, while PGlite is still compiling its WebAssembly — so that by the time
             * a read is asked for, the operating system has it.
             */
            const warming = held ? warm(this.data, readWarmList(this.warmList)) : undefined;
            try {
                const opened = previous ? await this.previous(importing ? this.readDump() : undefined) : this.pglite();
                fs = opened.fs;
                fs.record();
                const db = opened.db;
                let at = Date.now();
                await db.waitReady;
                details.readyMs = Date.now() - at;
                const version = await db
                    .query<{ value: string }>("select value from meta where key = 'schema'")
                    .catch(async (error: unknown) => {
                        // No `meta` table (42P01) is a database from before the schema was written
                        // down: a different schema, which starts again below without this copy. Any
                        // other failure is a database that could not answer, and goes where one that
                        // could not open goes — set aside, not deleted over a read that failed.
                        if ((error as { code?: unknown }).code === "42P01") {
                            return undefined;
                        }
                        // best-effort: the set-aside below releases the files whether or not this closes.
                        await db.close().catch(() => undefined);
                        throw error;
                    });
                if (Number(version?.rows[0]?.value) === schemaVersion) {
                    at = Date.now();
                    await db.exec(additions);
                    details.additionsMs = Date.now() - at;
                    this.keepWhatWasRead(fs, warming, details);
                    this.db = previous ? await this.moveOn(db, details) : db;
                    this.dropDump(importing);
                    // A database this build opened makes one it could not open history.
                    this.dropSetAside();
                    return { loaded: true };
                }
                this.log.info("the local database was written by a different schema; starting again");
                warming?.stop();
                await db.close();
                // Not kept: a different schema is this build deciding the rows are the wrong shape,
                // which no later launch will disagree with.
                rmSync(this.data, { recursive: true, force: true });
                rmSync(this.dump, { force: true });
            } catch (error) {
                await this.setAsideUnopenable(error, fs, warming);
            }
        }

        return this.startEmpty();
    }

    /** After an open that worked: says so, and deletes the dump when it was what was opened. */
    private dropDump(imported: boolean): void {
        if (!imported) {
            this.log.info("opened the local database");
            return;
        }
        // Only once it has opened and answered: a dump deleted before that is a copy
        // thrown away on the strength of a migration nobody has seen work.
        rmSync(this.dump, { force: true });
        this.log.info("moved the local database out of its checkpoint and onto the disk");
    }

    /**
     * After an open that worked: stops the warm-up, puts what the open read into `details`, and
     * keeps it as the next launch's warm list unless this open replayed a log.
     */
    private keepWhatWasRead(
        fs: SealedFilesystem,
        warming: Warming | undefined,
        details: Record<string, unknown>
    ): void {
        const read = fs.recorded();
        details.read = { files: Object.keys(read).length, blocks: countBlocks(read) };
        if (warming) {
            warming.stop();
            details.warmed = warming.summary();
        }
        // Not after a replay: what that open read was the log and everything it touched,
        // and the next open — a clean one, now — reads none of it.
        if (!details.unclean) {
            writeWarmList(this.warmList, read);
        }
    }

    /**
     * After an open that threw: logs what Postgres printed, releases the files it held, sets the
     * database directory aside and deletes the dump, so that an empty database can take its place.
     */
    private async setAsideUnopenable(
        error: unknown,
        fs: SealedFilesystem | undefined,
        warming: Warming | undefined
    ): Promise<void> {
        // A database that will not open was written by a different key, a different build, a
        // half-finished write — or, until ADR 0041, by this very build on Windows, every launch.
        // **The reason is what Postgres printed**, not the error: a PANIC reaches JavaScript
        // as `RuntimeError: Aborted()` and nothing else, which is all 1.0.12's log could say.
        this.log.warn(
            { err: error, postgres: fs?.output() ?? [], files: shapeOf(this.data) },
            "the local database could not be opened; starting again"
        );
        // Its descriptors first. An aborted Postgres never closes what it opened, and on
        // Windows a directory with an open file in it can be neither renamed nor removed.
        warming?.stop();
        // best-effort: a file still held makes the rename in `setAside` fail, which it logs.
        await fs?.closeFs().catch(() => undefined);
        this.setAside();
        rmSync(this.dump, { force: true });
    }

    /** Creates an empty database with the current schema, records the schema's version, and makes it the engine's. */
    private async startEmpty(): Promise<{ loaded: boolean }> {
        const db = this.pglite().db;
        await db.waitReady;
        await db.exec(schema);
        await db.query(
            "insert into meta (key, value) values ('schema', $1) on conflict (key) do update set value = $1",
            [String(schemaVersion)]
        );
        this.db = db;
        return { loaded: false };
    }

    /**
     * One PGlite, on the sealing filesystem.
     *
     * `extensions` at construction, not `create extension` in SQL: PGlite compiles each one in, so a
     * database opened without it cannot gain it afterwards.
     */
    private pglite(root = this.data): { db: PGlite; fs: SealedFilesystem } {
        const fs = new SealedFilesystem(root, this.sealer);
        const db = new PGlite({ fs, extensions: { pg_trgm }, postgresqlconf: settings });
        return { db, fs };
    }

    /** The engine of the previous major version, over the same directory. See `engine-move.ts`. */
    private async previous(dump?: Buffer): Promise<{ db: PGlite; fs: SealedFilesystem }> {
        const fs = new SealedFilesystem(this.data, this.sealer);
        const db = await previousEngine(fs, settings, dump && new Blob([new Uint8Array(dump)]));
        return { db, fs };
    }

    /**
     * Moves the copy `old` has open to the current engine, and returns the database to go on with.
     *
     * The new directory is filled beside the old one and takes its place only when every row is in it.
     * The old one goes when the new one has opened. So an app killed at any point of this still has a
     * whole copy: {@link finishInterruptedMove} puts the names right and the next launch starts over.
     *
     * **A move that fails costs nothing but the attempt.** A full disk is the likely reason, since both
     * directories exist for a while. The previous engine answers the same statements, so the copy is
     * used through it for this launch and the next one tries again.
     */
    private async moveOn(old: PGlite, details: Record<string, unknown>): Promise<PGlite> {
        const started = Date.now();
        const next = `${this.data}${movingSuffix}`;
        const replaced = `${this.data}${replacedSuffix}`;
        let current: { db: PGlite; fs: SealedFilesystem } | undefined;
        let oldClosed = false;
        try {
            rmSync(next, { recursive: true, force: true });
            rmSync(replaced, { recursive: true, force: true });
            current = this.pglite(next);
            await current.db.waitReady;
            await current.db.exec(schema);
            const { rows, bytes, buildIndexes } = await copyRows(old, current.db);
            oldClosed = true;
            await old.close();
            await buildIndexes();
            await current.db.close();
            renameSync(this.data, replaced);
            renameSync(next, this.data);
            current = this.pglite();
            await current.db.waitReady;
            await current.db.query("select value from meta where key = 'schema'");
            details.moved = { rows, bytes, ms: Date.now() - started };
        } catch (error) {
            this.log.warn({ err: error }, "could not move the local database to the new engine; using the old one");
            // best-effort: an open file would keep a directory from being replaced on Windows.
            await current?.fs.closeFs().catch(() => undefined);
            if (sealedDatabaseExists(replaced)) {
                rmSync(this.data, { recursive: true, force: true, maxRetries: 3 });
                renameSync(replaced, this.data);
            }
            this.removeQuietly(next);
            if (!oldClosed) {
                return old;
            }
            const again = await this.previous();
            await again.db.waitReady;
            return again.db;
        }
        // The blocks the old engine read say nothing about the new directory.
        rmSync(this.warmList, { force: true });
        this.removeQuietly(replaced);
        this.log.info(details.moved as Record<string, unknown>, "moved the local database to the new engine");
        return current.db;
    }

    /**
     * Puts the names right after an app that ended in the middle of {@link moveOn}: between its two
     * renames there is no `index.pgdata`, and the old directory is still whole, so it goes back.
     */
    private finishInterruptedMove(): void {
        const replaced = `${this.data}${replacedSuffix}`;
        if (!sealedDatabaseExists(this.data) && sealedDatabaseExists(replaced)) {
            rmSync(this.data, { recursive: true, force: true });
            renameSync(replaced, this.data);
        }
        this.removeQuietly(`${this.data}${movingSuffix}`);
    }

    /** Removes a directory nothing needs any more; one that will not go is tried again at the next open. */
    private removeQuietly(path: string): void {
        try {
            rmSync(path, { recursive: true, force: true, maxRetries: 3 });
        } catch (error) {
            this.log.warn({ err: error, path }, "could not remove a directory the local database has left");
        }
    }

    /**
     * Moves a database that would not open **out of the way instead of deleting it** (ADR 0041).
     *
     * Deleting was the rule while "would not open" meant a different key or a torn write. It stopped
     * being safe the day it also meant a bug of ours: 1.0.12 on Windows deleted a perfectly good
     * datadir on every launch, and each one was the only copy of what the push had delivered. One
     * generation is kept, beside the live one, and goes the next time a database opens — so a build
     * that fixes whatever refused it still has something to open, and a report still has the files.
     */
    private setAside(): void {
        const aside = `${this.data}${setAsideSuffix}`;
        try {
            rmSync(aside, { recursive: true, force: true });
            renameSync(this.data, aside);
            this.log.info({ aside }, "kept the local database that would not open beside the new one");
            return;
        } catch (error) {
            this.log.warn({ err: error }, "could not set the local database aside; removing it");
        }
        // A rename that failed leaves the directory in place, and a new database cannot share it.
        rmSync(this.data, { recursive: true, force: true, maxRetries: 3 });
    }

    /**
     * Throws away the generation kept beside the live datadir, without waiting for the next open.
     *
     * For a change of server: the set-aside copy is the previous instance's rows, and one that is kept
     * "until a database opens" would otherwise sit there under the new one for as long as nothing goes
     * wrong. See {@link setAside}.
     */
    forgetSetAside(): void {
        try {
            this.dropSetAside();
        } catch (error) {
            this.log.warn({ err: error }, "could not remove the database that was set aside");
        }
    }

    private dropSetAside(): void {
        for (const suffix of [setAsideSuffix, replacedSuffix]) {
            rmSync(`${this.data}${suffix}`, { recursive: true, force: true });
        }
    }

    /**
     * The connection, once there is one.
     *
     * Waits on {@link open} rather than opening on demand: a database nobody asked to open is a bug
     * in the wiring, and lazily starting one here would hide it behind a slow first search.
     */
    private async connection(): Promise<PGlite> {
        if (!this.opening) {
            throw new Error("The local database was never opened");
        }
        await this.opening;
        await turn();
        if (!this.db) {
            throw new Error("The local database is closed");
        }
        return this.db;
    }

    async query<T>(text: string, params: unknown[] = []): Promise<T[]> {
        const result = await (await this.connection()).query<T>(text, params);
        return result.rows;
    }

    /**
     * A write.
     *
     * Identical to {@link query}, and kept apart from it because the two say different things at the
     * call site. It used to arm the next checkpoint as well; since ADR 0041 a write is on disk by the
     * time it returns, in the WAL, the way Postgres has always done it.
     */
    async write(text: string, params: unknown[] = []): Promise<void> {
        await (await this.connection()).query(text, params);
        this.wrote();
    }

    /** Several writes in one round trip, for the harvest. */
    async exec(text: string): Promise<void> {
        await (await this.connection()).exec(text);
        this.wrote();
    }

    /** Arms the checkpoint that bounds what a crash leaves to replay. See {@link checkpointAfterMs}. */
    private wrote(): void {
        if (this.checkpointing) {
            return;
        }
        /*
         * **Queued, on a thread, behind what a request is waiting on** (2026-11-24).
         *
         * Run straight from the timer, a checkpoint held the thread outside its queue: a statement no
         * call had asked for, which the queue's accounting could not see and an urgent read could not
         * go ahead of. And a timer armed just before Android froze the app is overdue the moment it
         * thaws — which is the moment a tapped notification's reads arrive. The phone's fifth export
         * had copy reads waiting 0.45–0.9 s with nothing counted ahead of them.
         */
        this.checkpointing = setTimeout(() => {
            this.checkpointing = undefined;
            if (this.queueCheckpoint) {
                this.queueCheckpoint();
                return;
            }
            void this.checkpoint().catch((error: unknown) => {
                this.log.warn({ err: error }, "could not checkpoint the local database");
            });
        }, this.checkpointAfterMs);
        this.checkpointing.unref?.();
    }

    /** Writes the log back into the tables now. Nothing when the database is closed. See {@link checkpointAfterMs}. */
    async checkpoint(): Promise<void> {
        const db = this.db;
        if (!db) {
            return;
        }
        const started = Date.now();
        await db.exec("checkpoint");
        this.log.debug({ ms: Date.now() - started }, "checkpointed the local database");
    }

    async close(): Promise<void> {
        // Awaited before anything is torn down: closing while the open is still in flight would leave
        // a PGlite instance nobody holds, still finishing its boot, after the process has decided to go.
        await this.opening?.catch(() => undefined);
        clearTimeout(this.checkpointing);
        this.checkpointing = undefined;
        const db = this.db;
        this.db = undefined;
        this.opening = undefined;
        // Which closes the filesystem under it, and with it every descriptor this process holds.
        await db?.close();
    }

    /**
     * Everything, for a sign-out or a change of account.
     *
     * The tables are emptied rather than the directory removed, because this database is open and
     * about to answer more queries; the directory goes when the copy does, with the rest of it.
     */
    async clear(): Promise<void> {
        await this.exec(
            "truncate container; truncate container_text; truncate container_blob; truncate container_blob_listed; truncate search_document;"
        );
    }

    // --- internals --------------------------------------------------------------------------------

    /** The sealed dump of an installation older than ADR 0041, for the one launch that imports it. */
    private readDump(): Buffer | undefined {
        try {
            return this.sealer.open(readFileSync(this.dump));
        } catch (error) {
            this.log.warn({ err: error }, "the old checkpoint would not unseal; starting the database again");
            rmSync(this.dump, { force: true });
            return undefined;
        }
    }
}
