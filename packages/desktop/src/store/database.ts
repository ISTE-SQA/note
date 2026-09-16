import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fuzzyExtensionSql, fuzzyIndexSql, searchVectorSql } from "@note/search-sql";
import type { Sealer } from "./crypto.js";
import type { Logger } from "../logger.js";

/**
 * The local copy's **database** (ADR 0061, widened by ADR 0135): Postgres, compiled to WebAssembly,
 * held in memory and checkpointed to disk as one sealed file.
 *
 * ### Why this exists at all
 *
 * [ADR 0041](../../../../docs/adr/0041-the-local-copy.md) chose a sealed cache of *responses*, and
 * one paragraph in it decided everything downstream: every SQLite binding but `node:sqlite` is a
 * native module, a native module in Electron must be rebuilt per ABI and per platform, and the
 * Windows build runs on Linux. That ruled out SQLCipher, which forced per-value encryption, which
 * made a full-text index unwritable — an index over sealed text is not an index — which is why
 * [ADR 0044](../../../../docs/adr/0044-offline-search-is-over-what-you-have.md) built one in memory
 * on the first search of every launch and threw it away with the process.
 *
 * PGlite has no ABI, no `node-gyp` and no per-platform rebuild, so that whole chain comes apart. The
 * copy can be a real database again, and the questions 0044 declined — a subtree filter, a date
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
 * ### Why memory, and what a checkpoint is not
 *
 * `memoryfs` and a sealed dump, rather than a filesystem that seals blocks as it writes them. A
 * block-sealing `Filesystem` is reachable — `BaseFilesystem` is a documented extension point — and it
 * is the right endpoint when the copy outgrows memory. It is also the most security-sensitive code
 * that would exist in this repository and its failure mode is silent, which makes it the wrong place
 * to start.
 *
 * So: a **checkpoint is not durability**. A crash loses whatever arrived since the last one. For a
 * cache that is a rebuild rather than a loss, which is exactly why nothing of record may live here.
 */

/**
 * Bumped whenever the shape below changes.
 *
 * A dump written by an older version is **discarded**, not migrated. Migrations are for data you
 * cannot recreate; every row here can be harvested again from the response cache in the time it takes
 * to walk it, and a migration path for a cache is a second schema history to keep correct for no gain.
 */
/**
 * Bumped to 4 by the trigram index (ADR 0067): a checkpoint written by version 3 has no `pg_trgm` in
 * it, so the correction pass would raise rather than answer. A mismatch throws the dump away and
 * rebuilds, which is what this number is for.
 *
 * Bumped to 5 when the projection became the **read** surface and not only the searchable one: a
 * version-4 checkpoint holds seven of a container's columns, which is enough to find a row and not
 * enough to answer with it.
 */
const schemaVersion = 6;

/**
 * Tables added **without** bumping {@link schemaVersion}, run on every open, a checkpoint included.
 *
 * A bump discards the checkpoint and rebuilds from the response cache, and since ADR 0137 that is no
 * longer a rebuild: the push writes rows straight into this database and never into the cache, and
 * the push's watermark lives in the store, so a copy filled over the socket would come back empty and
 * never be sent its rows again. So a new table that starts empty and means "not known yet" when it is
 * empty is added here, idempotently, and the checkpoint is kept.
 *
 * `container_blob_listed` is which containers' blob listings this machine has actually been given
 * (ADR 0158). `container_blob` has no row for a container that references nothing, so without this
 * "no files" and "never told" were the same empty result — and the model answered `[]` for both.
 *
 * **Run last, in both paths.** A statement here may reach a table the schema creates — the source
 * dates below alter two of them — so this goes at the *end* of the schema string as well as being
 * executed on its own against a checkpoint that is already open.
 */
const additions = `
create table if not exists container_blob_listed (container_id uuid primary key);

-- The source's dates, and the copy's resolved answer (ADR 0182). Columns rather than a new schema
-- version for the reason stated above: a bump throws the checkpoint away, and these start empty
-- meaning "not known yet", which is exactly what a container that has never been re-sent should say.
alter table container add column if not exists source_created_at timestamptz;
alter table container add column if not exists source_updated_at timestamptz;
alter table search_document add column if not exists shown_created_at timestamptz;
alter table search_document add column if not exists shown_updated_at timestamptz;
create index if not exists search_document_shown_updated_idx on search_document (shown_updated_at);
create index if not exists search_document_shown_created_idx on search_document (shown_created_at);

-- Filled once, for the rows a copy already holds: the same expression the platform's own index uses,
-- so a date filter answers the same offline as online without waiting for every row to be re-sent.
-- The second statement is for an indexed body whose container row this machine has never been given,
-- which is a real state here and not on the server (see "No foreign key between them" below).
update search_document sd
   set shown_created_at = coalesce(c.source_created_at, c.created_at),
       shown_updated_at = coalesce(c.source_updated_at, c.source_created_at, c.updated_at)
  from container c
 where c.id = sd.container_id and sd.shown_updated_at is null;
update search_document set shown_created_at = updated_at, shown_updated_at = updated_at
 where shown_updated_at is null;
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
const schema = `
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

export class LocalDatabase {
    private db: PGlite | undefined;
    /**
     * The opening, in flight.
     *
     * Every query waits on this rather than the launch waiting on it. Reading a checkpoint back is
     * about a quarter of a second and a cold boot is a second and a bit, and neither is time a window
     * should spend not existing — nothing on the launch path searches, and the first thing that does
     * is a person pressing `Ctrl+F`.
     */
    private opening: Promise<{ loaded: boolean }> | undefined;
    /** Set by every write, cleared by a checkpoint: a quiet app writes its dump once and stops. */
    private dirty = false;
    private checkpointing: Promise<void> | undefined;

    constructor(
        private readonly file: string,
        private readonly sealer: Sealer,
        private readonly log: Logger
    ) {}

    /**
     * Brings the database up: the checkpoint if there is one that opens, an empty database if not.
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
        const dump = this.readDump();
        if (dump) {
            try {
                // `extensions` at construction, not `create extension` in SQL: PGlite compiles each
                // one in, so a database opened without it cannot gain it afterwards.
                const db = new PGlite({ loadDataDir: new Blob([new Uint8Array(dump)]), extensions: { pg_trgm } });
                await db.waitReady;
                const version = await db
                    .query<{ value: string }>("select value from meta where key = 'schema'")
                    .catch(() => undefined);
                if (Number(version?.rows[0]?.value) === schemaVersion) {
                    await db.exec(additions);
                    this.db = db;
                    this.log.info("opened the local database from its checkpoint");
                    return { loaded: true };
                }
                this.log.info("the checkpoint was written by a different schema; starting again");
                await db.close();
            } catch (error) {
                // A dump that will not open is a dump written by a different key, a different build,
                // or a half-finished write. All three mean the same thing for a cache.
                this.log.warn({ err: error }, "the checkpoint could not be opened; starting again");
            }
        }

        const db = new PGlite({ extensions: { pg_trgm } });
        await db.waitReady;
        await db.exec(schema);
        await db.query(
            "insert into meta (key, value) values ('schema', $1) on conflict (key) do update set value = $1",
            [String(schemaVersion)]
        );
        this.db = db;
        this.dirty = true;
        return { loaded: false };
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
        if (!this.db) {
            throw new Error("The local database is closed");
        }
        return this.db;
    }

    async query<T>(text: string, params: unknown[] = []): Promise<T[]> {
        const result = await (await this.connection()).query<T>(text, params);
        return result.rows;
    }

    /** A write. Identical to {@link query} except that it arms the next checkpoint. */
    async write(text: string, params: unknown[] = []): Promise<void> {
        await (await this.connection()).query(text, params);
        this.dirty = true;
    }

    /** Several writes in one round trip, for the harvest. */
    async exec(text: string): Promise<void> {
        await (await this.connection()).exec(text);
        this.dirty = true;
    }

    /**
     * Writes the database out, sealed, if anything has changed since the last time.
     *
     * Through a temporary file and a rename, because the alternative to an atomic replace is a window
     * in which the checkpoint on disk is half of one — and the whole file is a single sealed value, so
     * half of it authenticates as nothing at all.
     *
     * `dumpDataDir` gzips by default, which is worth having: 2000 rows are 41 MB raw and 4.6 MB
     * compressed, and the compression costs about a quarter of a second against six hundredths.
     * Written on a timer rather than per write for exactly that reason.
     */
    async checkpoint(): Promise<void> {
        if (!this.db || !this.dirty) {
            return;
        }
        // Serialised: two dumps at once on a single-connection database is one of them waiting, and
        // the timer must not stack up behind a slow one.
        this.checkpointing ??= this.writeDump().finally(() => {
            this.checkpointing = undefined;
        });
        await this.checkpointing;
    }

    async close(): Promise<void> {
        // Awaited before anything is torn down: closing while the open is still in flight would leave
        // a PGlite instance nobody holds, still finishing its boot, after the process has decided to go.
        await this.opening?.catch(() => undefined);
        await this.checkpoint().catch((error: unknown) => {
            this.log.warn({ err: error }, "could not write the last checkpoint");
        });
        const db = this.db;
        this.db = undefined;
        this.opening = undefined;
        await db?.close();
    }

    /** Everything, for a sign-out or a change of account. The checkpoint goes with it. */
    async clear(): Promise<void> {
        await this.exec(
            "truncate container; truncate container_text; truncate container_blob; truncate container_blob_listed; truncate search_document;"
        );
        rmSync(this.file, { force: true });
        this.dirty = false;
    }

    // --- internals --------------------------------------------------------------------------------

    private async writeDump(): Promise<void> {
        const started = Date.now();
        const dumped = await (await this.connection()).dumpDataDir();
        const bytes = Buffer.from(await dumped.arrayBuffer());
        const sealed = this.sealer.seal(bytes);
        mkdirSync(dirname(this.file), { recursive: true });
        const temporary = `${this.file}.writing`;
        writeFileSync(temporary, sealed);
        renameSync(temporary, this.file);
        this.dirty = false;
        this.log.debug({ bytes: sealed.length, ms: Date.now() - started }, "checkpointed the local database");
    }

    private readDump(): Buffer | undefined {
        let sealed: Buffer;
        try {
            sealed = readFileSync(this.file);
        } catch {
            return undefined;
        }
        try {
            return this.sealer.open(sealed);
        } catch (error) {
            this.log.warn({ err: error }, "the checkpoint would not unseal; dropping it");
            rmSync(this.file, { force: true });
            return undefined;
        }
    }
}
