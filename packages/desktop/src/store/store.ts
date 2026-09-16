import { decode, encode, type StoredEncoding } from "@note/compression";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Sealer } from "./crypto.js";
import type { HeldByContainer, LocalHeld } from "./usage.js";
import type { Logger } from "../logger.js";

/**
 * The local copy (ADR 0041).
 *
 * ### What it is
 *
 * A durable cache of what the platform answered, in front of the proxy the whole desktop app is built
 * around (ADR 0039). Every `GET /api/…` that succeeds is written here; every one that fails because
 * the network did is answered from here. That is the whole offline read path, and it is one mechanism
 * rather than a second implementation of the server's semantics — there is no local copy of the ACL,
 * no local container service, and nothing that can disagree with the server about what a container is.
 *
 * The honest limit of the model: it can only answer a request it has seen before. "Everything" is
 * therefore a **walk** that asks for the same URLs the client would (see `Backfill`), not a special
 * export, and a page of children nobody has ever paged to is not there.
 *
 * ### Why `node:sqlite`
 *
 * It is in the runtime. Every other SQLite binding is a native module, and a native module in an
 * Electron app has to be rebuilt per ABI *and per platform* — which the Windows build cannot do,
 * because it runs on Linux and `@electron/rebuild` for win32 needs Windows. A store that cannot be
 * built by the build image is a store that does not ship. Encryption is therefore per value rather
 * than per file, which is what `crypto.ts` is about.
 *
 * ### What is stored in the clear
 *
 * The key of a row, its size and its timestamps. Bodies and content types are sealed. Someone with
 * the file learns which paths this account has fetched — which does leak container ids — and nothing
 * about what came back. Eviction and the size limit are answerable without a key, which is the reason
 * the line is drawn there.
 */

/** How much of the instance is kept on this machine. The user's setting, exactly as they were asked. */
export type OfflinePolicy =
    | { mode: "nothing" }
    /** Whatever has been opened, newest first, evicted least-recently-used until it fits. */
    | { mode: "recent"; limitBytes: number }
    /** Everything the account can read, no eviction. */
    | { mode: "all" };

export const defaultPolicy: OfflinePolicy = { mode: "recent", limitBytes: 2 * 1024 * 1024 * 1024 };

/** A plugin's frontend bundle, which the size limit does not evict. See {@link LocalStore.enforce}. */
function pluginAsset(path: string): boolean {
    return /^\/api\/plugins\/[^/]+\/assets\//.test(path);
}

/**
 * A CRDT document or a logged update of one, which the size limit does not evict either.
 *
 * Everything else in here is an **answer**, and the whole argument for dropping the least recently
 * used one is that it can be fetched again. A document cannot: a peer's copy is the only place an
 * edit made offline exists until the server has been shown it, so evicting one is losing somebody's
 * work with nothing failing anywhere. It is also small beside what fills the copy — a Loro snapshot
 * against the blob bytes of the same container — so exempting it costs the limit very little.
 *
 * Turning the copy off entirely still takes them: `clear()` is not this loop.
 */
function document(path: string): boolean {
    return path.startsWith("crdt:") || path.startsWith("crdt-log:");
}

/** Where a blob body is kept. See {@link LocalStore.blobsFor}. */
const blobPrefix = "/api/blobs/";

/**
 * The first string that sorts after every string beginning with `prefix`.
 *
 * What turns "begins with" into a range the primary-key index can answer: everything from `prefix`
 * up to, but not including, `prefix` with its last character stepped on by one. Paths are ASCII and
 * a prefix is never empty, so there is no case this has to be clever about.
 */
function ceiling(prefix: string): string {
    return prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
}

export interface CachedResponse {
    status: number;
    contentType: string;
    body: Buffer;
    /** When it was fetched, so a caller can say how old what it is showing is. */
    fetchedAt: number;
}

const schema = `
create table if not exists response (
    path text primary key,
    status integer not null,
    content_type text not null,
    body blob not null,
    bytes integer not null,
    fetched_at integer not null,
    used_at integer not null
) strict;
create index if not exists response_used_idx on response (used_at);
create table if not exists meta (key text primary key, value text not null) strict;
`;

/**
 * Columns added to {@link schema} after copies of it existed in the wild.
 *
 * There is no version number here and there should not be one: unlike the projection database next
 * door, this file **cannot be rebuilt** — since ADR 0137 the push writes rows nothing re-fetches —
 * so a schema change is an `alter table` and not a discard. `pragma table_info` is how it is made
 * idempotent; `alter table … add column` is not conditional in SQLite.
 *
 * `encoding` says how a row's body is stored (ADR 0176). Every row written before it existed is
 * `identity`, which is the default and is also what it actually is.
 */
const additions: { table: string; column: string; definition: string }[] = [
    { table: "response", column: "encoding", definition: "text not null default 'identity'" }
];

export class LocalStore {
    private readonly db: DatabaseSync;
    /** The last number handed out by {@link LocalStore.stamp}. */
    private lastUse = 0;
    /**
     * Statements, kept rather than re-prepared.
     *
     * `prepare` parses and plans; these run tens of thousands of times during a copy, and the same
     * dozen strings every time. Keyed by the SQL itself so that a caller cannot get the wrong one.
     */
    private readonly statements = new Map<string, StatementSync>();
    /** Whether a write transaction is open, waiting for this turn of the event loop to end. */
    private grouping = false;

    constructor(
        file: string,
        private readonly sealer: Sealer,
        private readonly log: Logger
    ) {
        mkdirSync(dirname(file), { recursive: true });
        this.db = new DatabaseSync(file);
        // WAL so a read while a write is in flight does not block, and so a crash leaves a file that
        // opens. `synchronous = normal` is the WAL-appropriate trade: a power cut can lose the last
        // transaction, and the last transaction is a cached response we can fetch again.
        this.db.exec("pragma journal_mode = wal");
        this.db.exec("pragma synchronous = normal");
        this.db.exec(schema);
        for (const { table, column, definition } of additions) {
            const present = this.db
                .prepare(`select count(*) as n from pragma_table_info(?) where name = ?`)
                .get(table, column) as { n: number };
            if (present.n === 0) {
                this.db.exec(`alter table ${table} add column ${column} ${definition}`);
            }
        }
    }

    close(): void {
        // Whatever this turn wrote goes in before the file does.
        this.settle();
        this.db.close();
    }

    /**
     * The time, but never twice.
     *
     * `used_at` orders the eviction, so it is a *sequence* of uses that happens to be measured in
     * milliseconds — and a millisecond is long enough to serve several responses. Two rows stamped
     * with the same number are two rows the eviction cannot tell apart, and it then drops whichever
     * SQLite happens to return first: the page somebody is reading rather than the one they closed
     * an hour ago. Stepping forward when the clock has not is what makes least-recently-used mean
     * least recently used.
     */
    private stamp(): number {
        this.lastUse = Math.max(Date.now(), this.lastUse + 1);
        return this.lastUse;
    }

    /** A prepared statement, kept. See {@link LocalStore.statements}. */
    private statement(sql: string): StatementSync {
        const held = this.statements.get(sql);
        if (held) {
            return held;
        }
        const prepared = this.db.prepare(sql);
        this.statements.set(sql, prepared);
        return prepared;
    }

    /**
     * Puts every write of one turn of the event loop into **one transaction**.
     *
     * A cache write is a WAL commit, and a commit is most of what a write costs: measured on this
     * box, 20,000 sealed rows are 2.6 seconds one statement at a time and 1.1 seconds in a single
     * transaction. A first copy makes about three of these per container — the row, the text
     * projection, the blob listing — so on the development instance's 10,111 containers it was
     * **4.2 seconds of the 8.2 the whole copy took**, spent in `node:sqlite`, which is synchronous
     * and therefore blocking the process while it happens.
     *
     * The window is one turn, not a timer: `setImmediate` fires after the callbacks already queued,
     * so a burst of responses arriving together is one commit and a single write on an idle app is
     * still committed before anything else can observe it. There is no case where a caller has to
     * know about this — reads go through the same connection and see the transaction's own writes.
     *
     * What it costs is that a crash loses this turn's writes rather than the last statement's, which
     * is the trade `synchronous = normal` already makes and for the same reason: these are cached
     * responses, and the worst of losing one is fetching it again. **The outbox is a different
     * database** with its own connection and its own durability, and nothing here touches it.
     *
     * The one constraint it adds: **a second connection to this file, opened while the transaction is
     * open, is refused** with `database is locked`. There is one connection per copy — that is the
     * design, not an accident of this — and the only thing in the repo that opens a second is the
     * survival test simulating somebody else's key, which now waits a turn first.
     */
    private group(): void {
        if (this.grouping) {
            return;
        }
        this.db.exec("begin");
        this.grouping = true;
        setImmediate(() => this.settle());
    }

    private settle(): void {
        if (!this.grouping) {
            return;
        }
        this.grouping = false;
        try {
            this.db.exec("commit");
        } catch (error) {
            // A commit that fails leaves the rows behind rather than the process: this is a cache,
            // and the next pass writes them again.
            this.log.warn({ err: error }, "a turn's worth of cached responses could not be committed");
        }
    }

    /**
     * What was answered for this path, if anything, and marks it used — which is what makes eviction
     * least-recently-*used* rather than least-recently-written. A row that will not open is deleted
     * and reported as a miss; see `Sealer.open`.
     */
    get(path: string): CachedResponse | undefined {
        const row = this.db
            .prepare("select status, content_type, body, encoding, fetched_at from response where path = ?")
            .get(path) as
            | { status: number; content_type: string; body: Uint8Array; encoding: string; fetched_at: number }
            | undefined;
        if (!row) {
            return undefined;
        }
        try {
            // Unsealed, then decompressed, which is the order {@link LocalStore.put} wrote them in
            // and the only order that could work: sealed bytes are indistinguishable from random and
            // compressing them would be pure loss.
            const body = decode(this.sealer.open(Buffer.from(row.body)), row.encoding as StoredEncoding);
            this.group();
            this.statement("update response set used_at = ? where path = ?").run(this.stamp(), path);
            return {
                status: row.status,
                contentType: this.sealer.openText(Buffer.from(row.content_type, "base64")),
                body,
                fetchedAt: row.fetched_at
            };
        } catch (error) {
            this.log.warn({ err: error, path }, "a stored response could not be opened; dropping it");
            this.group();
            this.statement("delete from response where path = ?").run(path);
            return undefined;
        }
    }

    /**
     * Writes one answer, compressed when that is smaller (ADR 0176).
     *
     * **Compressed, then sealed, in that order.** AES-GCM output is indistinguishable from random, so
     * sealing first would leave nothing for the compressor to find — the two steps commute in neither
     * direction and only this one works.
     *
     * The decision is `@note/compression`'s, and it is the same one the server makes about the same
     * bytes: a denylist of formats that carry their own compression, an attempt on everything else,
     * and the result kept only if it wins by a percent. Sharing that module is what stops the two
     * halves from disagreeing about a file they both hold.
     *
     * `bytes` is what the row actually occupies, as it always was — it is what the copy's limit is
     * spent against and what the eviction frees, so a compressed body is a file that fits rather than
     * one that pushes something else out.
     */
    put(path: string, response: { status: number; contentType: string; body: Buffer }): void {
        const stored = encode(response.body, response.contentType);
        const sealed = this.sealer.seal(stored.bytes);
        this.group();
        const now = this.stamp();
        this.db
            .prepare(
                `insert into response (path, status, content_type, body, encoding, bytes, fetched_at, used_at)
                 values (?, ?, ?, ?, ?, ?, ?, ?)
                 on conflict(path) do update set
                    status = excluded.status,
                    content_type = excluded.content_type,
                    body = excluded.body,
                    encoding = excluded.encoding,
                    bytes = excluded.bytes,
                    fetched_at = excluded.fetched_at,
                    used_at = excluded.used_at`
            )
            .run(
                path,
                response.status,
                this.sealer.seal(response.contentType).toString("base64"),
                sealed,
                stored.encoding,
                sealed.length,
                now,
                now
            );
    }

    forget(path: string): void {
        this.group();
        this.statement("delete from response where path = ?").run(path);
    }

    /**
     * One answer and its other pages: `path`, and every `path?query` stored beside it.
     *
     * For the caller that has to find a *set* of related answers rather than one: a container's
     * children listing is paged, so it is stored under `/children`, `/children?after=…`, and so on,
     * and a structural change made offline has to amend whichever page holds the row. Deliberately
     * not a `get` — it returns paths, and the bodies are still sealed until somebody asks for one.
     *
     * **This was called `pathsUnder`, and the name is what broke `forgetContainer`.** It reads like a
     * prefix match and is not one: the `like` is `path?%`, and `?` is a literal in `like` — only `%`
     * and `_` are wildcards — so `/api/containers/<id>/` matched nothing at all and a forgotten
     * container kept its listing, its projection, its blob list and its snapshot. Renamed to say what
     * it does, with {@link pathsUnder} below now doing what the other caller meant.
     */
    pagesOf(path: string): string[] {
        const rows = this.db
            .prepare("select path from response where path = ? or path like ? order by rowid")
            .all(path, `${path}?%`) as { path: string }[];
        return rows.map((row) => row.path);
    }

    /**
     * Every stored path beginning with a prefix, in insertion order.
     *
     * A range over the primary key rather than a `like`, for two reasons. It uses the index, which
     * matters because the sweep at the end of a full pass calls this once per container the server no
     * longer has — a scan of the whole table each time is a launch spent deleting. And it needs no
     * escaping: a `like` pattern would have to quote `%` and `_`, and a path is somebody else's id.
     */
    pathsUnder(prefix: string): string[] {
        const rows = this.db
            .prepare("select path from response where path >= ? and path < ? order by rowid")
            .all(prefix, ceiling(prefix)) as { path: string }[];
        return rows.map((row) => row.path);
    }

    /**
     * The blob bodies fetched **for one container**, which live nowhere near it.
     *
     * A blob is stored under `/api/blobs/<blob>/content?containerId=<container>` — the URL the shell
     * builds, `containerId` and all — so it is not below `/api/containers/<id>/` and the sweep above
     * cannot reach it. Left behind, a deleted image keeps its pixels on this machine for ever, which
     * is the one kind of row where "forgotten" has to mean the bytes as well as the answer.
     *
     * Keyed by the container rather than the blob on purpose: the same blob referenced by two
     * containers is two rows here, and deleting one leaves the other's copy where it is, which is
     * refcounting done by the only means a cache has.
     */
    blobsFor(containerId: string): string[] {
        const rows = this.db
            .prepare("select path from response where path >= ? and path < ? and instr(path, ?) > 0 order by rowid")
            .all(blobPrefix, ceiling(blobPrefix), `containerId=${containerId}`) as { path: string }[];
        return rows.map((row) => row.path);
    }

    /** Everything, for a sign-out or a change of account. The file stays; what was in it does not. */
    clear(): void {
        this.group();
        this.db.exec("delete from response");
        // And the watermarks with it. Every one of them is a statement *about the contents* — how far
        // the walk got, which registry version's plugin files are all here — and the contents are now
        // gone. Left behind, they would tell the next pass that its work was already done.
        this.db.exec("delete from meta");
    }

    size(): { bytes: number; rows: number } {
        const row = this.statement("select coalesce(sum(bytes), 0) as bytes, count(*) as rows from response").get() as
            | { bytes: number; rows: number }
            | undefined;
        return { bytes: row?.bytes ?? 0, rows: row?.rows ?? 0 };
    }

    /**
     * {@link size}, broken down by the container each row belongs to (ADR 0163).
     *
     * A row names its container in one of three places, and each is a fixed offset: an answer under
     * `/api/containers/<id>/…`, a document under `crdt:<kind>:<id>` or its log, and a file under
     * `/api/blobs/<blob>/content?containerId=<id>` (see {@link blobsFor}). Anything else — a listing
     * across containers, the account, a plugin's bundle — belongs to none, and is counted as such
     * rather than dropped, so the parts add up to the total.
     *
     * One pass over the table, grouped in SQLite. It is a scan, which is why the caller caches it.
     */
    held(): LocalHeld {
        const rows = this.statement(
            `
            select kind, container_id, count(*) as rows, coalesce(sum(bytes), 0) as bytes from (
                select bytes,
                    case
                        when path glob '/api/plugins/*/assets/*' then 'code'
                        when path >= '${blobPrefix}' and path < '${ceiling(blobPrefix)}'
                             and instr(path, 'containerId=') > 0 then 'file'
                        else 'document'
                    end as kind,
                    case
                        when path glob '/api/containers/????????-????-????-????-????????????*' then substr(path, 17, 36)
                        when path glob 'crdt:content:*' then substr(path, 14, 36)
                        when path glob 'crdt:tree:*' then substr(path, 11, 36)
                        when path glob 'crdt-log:content:*' then substr(path, 18, 36)
                        when path glob 'crdt-log:tree:*' then substr(path, 15, 36)
                        when path >= '${blobPrefix}' and path < '${ceiling(blobPrefix)}'
                             and instr(path, 'containerId=') > 0
                            then substr(path, instr(path, 'containerId=') + 12, 36)
                    end as container_id
                from response
            )
            group by kind, container_id
        `
        ).all() as { kind: "code" | "file" | "document"; container_id: string | null; rows: number; bytes: number }[];

        const byContainer = new Map<string, HeldByContainer>();
        const held: LocalHeld = { containers: [], code: { rows: 0, bytes: 0 }, other: { rows: 0, bytes: 0 } };
        for (const row of rows) {
            if (row.kind === "code") {
                held.code.rows += row.rows;
                held.code.bytes += row.bytes;
                continue;
            }
            if (row.container_id === null) {
                held.other.rows += row.rows;
                held.other.bytes += row.bytes;
                continue;
            }
            const entry =
                byContainer.get(row.container_id) ??
                byContainer
                    .set(row.container_id, { containerId: row.container_id, documentBytes: 0, fileBytes: 0 })
                    .get(row.container_id)!;
            if (row.kind === "file") {
                entry.fileBytes += row.bytes;
            } else {
                entry.documentBytes += row.bytes;
            }
        }
        held.containers = [...byContainer.values()];
        return held;
    }

    /**
     * Brings the store within the policy's limit, dropping the least recently used first.
     *
     * Deliberately not run per write: it is a sort over the whole table, and a cache that compacts on
     * every keystroke's worth of traffic spends more time deciding what to drop than fetching. The
     * proxy calls it on a timer and after a backfill.
     */
    enforce(policy: OfflinePolicy): { dropped: number; bytes: number } {
        if (policy.mode === "all") {
            return { dropped: 0, bytes: this.size().bytes };
        }
        if (policy.mode === "nothing") {
            const before = this.size();
            this.clear();
            return { dropped: before.rows, bytes: 0 };
        }

        let { bytes } = this.size();
        if (bytes <= policy.limitBytes) {
            return { dropped: 0, bytes };
        }
        const victims = this.statement("select path, bytes from response order by used_at asc").all() as {
            path: string;
            bytes: number;
        }[];
        this.group();
        const remove = this.statement("delete from response where path = ?");
        let dropped = 0;
        for (const victim of victims) {
            if (bytes <= policy.limitBytes) {
                break;
            }
            /*
             * A plugin's code is not a page, and is not evicted like one.
             *
             * Everything else in here is *content* — one container the person can be without — and
             * dropping the least recently used of those costs them that one thing. A plugin bundle
             * is the machinery that draws all of them: evict the document plugin's chunks to make
             * room for a document, and the document no longer opens. It is also small (every
             * first-party plugin together is a few tens of megabytes, against a limit measured in
             * gigabytes) and it is fetched deliberately in advance rather than as a side effect of
             * reading something, so it is not "least recently used" in any sense that means what
             * the sort means.
             *
             * Turning the copy off entirely still takes it: `clear()` is not this loop.
             */
            if (pluginAsset(victim.path) || document(victim.path)) {
                continue;
            }
            remove.run(victim.path);
            bytes -= victim.bytes;
            dropped += 1;
        }
        this.log.info({ dropped, bytes }, "brought the local copy within its limit");
        return { dropped, bytes };
    }

    /**
     * Whether the copy holds a path at all, without opening what it holds.
     *
     * {@link get} unseals the body and stamps the row as used, which is right for answering a
     * request and wrong for asking a question about a thousand of them: the plugin-asset pass checks
     * every file of every bundle on a timer, and doing that through `get` would decrypt forty
     * megabytes to find out that nothing needs fetching — and would reset the eviction order of
     * every row it touched while it was at it.
     */
    has(path: string): boolean {
        return this.statement("select 1 from response where path = ?").get(path) !== undefined;
    }

    /** Every path the copy holds, for the offline index to walk. */
    paths(): string[] {
        return (this.statement("select path from response").all() as { path: string }[]).map((row) => row.path);
    }

    /** Small values that belong to the store rather than to the session — the backfill's watermark. */
    meta(key: string): string | undefined {
        const row = this.statement("select value from meta where key = ?").get(key) as { value: string } | undefined;
        return row?.value;
    }

    setMeta(key: string, value: string): void {
        this.group();
        this.db
            .prepare(
                "insert into meta (key, value) values (?, ?) on conflict(key) do update set value = excluded.value"
            )
            .run(key, value);
    }

    forgetMeta(key: string): void {
        this.group();
        this.statement("delete from meta where key = ?").run(key);
    }

    /**
     * Every meta key beginning with a prefix.
     *
     * `meta` began as a handful of named watermarks, which is why everything else here reads one key
     * by name. It now also carries a *set*: which documents hold work the server has not
     * acknowledged (`sync/documents.ts`), whose whole purpose is to be enumerable by a process that
     * was not running when the marks were made.
     */
    metaKeys(prefix: string): string[] {
        const rows = this.db
            .prepare("select key from meta where key >= ? and key < ? order by key")
            .all(prefix, ceiling(prefix)) as { key: string }[];
        return rows.map((row) => row.key);
    }
}
