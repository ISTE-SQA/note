import type { PGlite } from "@electric-sql/pglite";
import type { SealedFilesystem } from "./sealed-fs.js";

/**
 * Moving a copy from one PostgreSQL major version to the next (ADR 0041).
 *
 * A PostgreSQL data directory can only be opened by the major version that wrote it, and PGlite 0.6
 * is PostgreSQL 19 where every installation before it holds a directory of PostgreSQL 18. The rows
 * cannot be thrown away and asked for again: the push writes them straight into this database and
 * keeps its watermark elsewhere, so an emptied copy would never be sent them a second time. And there
 * is no `pg_upgrade` in WebAssembly. So the app carries the previous engine as well (`pglite-pg18`,
 * the same package under another name), reads the old directory with it, and copies the rows into a
 * new one. `DatabaseEngine` decides when, and swaps the directories; this module reads and copies.
 *
 * **The next major version** needs the same again: alias the engine being left, and raise
 * {@link previousMajor}. The alias can go when no copy that old is left to open.
 */

/** The major version `pglite-pg18` reads. A directory of any other but the current one is not opened. */
export const previousMajor = 18;

/**
 * How many 8 KiB pages of a table cross at a time. Small because a page is not all a row holds: long
 * text is stored outside it, so a few pages can bring megabytes along, and all of a piece is in
 * memory at once, twice.
 */
const pagesPerPiece = 32;

/** How much is written before the new database is checkpointed, which is what lets its log be reused. */
const checkpointEveryBytes = 64 * 1024 * 1024;

/** The major version that wrote a data directory, or undefined when it does not say or cannot be read. */
export function majorOf(fs: SealedFilesystem): number | undefined {
    try {
        const fd = fs.open("/PG_VERSION");
        try {
            const bytes = Buffer.alloc(16);
            const read = fs.read(fd, bytes, 0, bytes.length, 0);
            const major = Number.parseInt(bytes.toString("latin1", 0, read), 10);
            return Number.isNaN(major) ? undefined : major;
        } finally {
            fs.close(fd);
        }
    } catch {
        // Written by another key, or torn. The open that follows fails and says so.
        return undefined;
    }
}

/**
 * The previous engine over a filesystem. Loaded only when a directory needs it: it is a second
 * WebAssembly module, and no launch after the move has a use for it.
 */
export async function previousEngine(
    fs: SealedFilesystem,
    settings: string[],
    dump: Blob | undefined
): Promise<PGlite> {
    const [{ PGlite: Previous }, { pg_trgm }] = await Promise.all([
        import("pglite-pg18"),
        import("pglite-pg18/contrib/pg_trgm")
    ]);
    const db = new Previous({
        // The two versions declare the same filesystem interface, each in its own types.
        fs: fs as unknown as NonNullable<ConstructorParameters<typeof Previous>[0]>["fs"],
        extensions: { pg_trgm },
        postgresqlconf: settings,
        ...(dump && { loadDataDir: dump })
    });
    return db as unknown as PGlite;
}

/** One table to copy: its columns that hold a value of their own, and its size in pages. */
interface Table {
    name: string;
    columns: string[];
    pages: number;
}

const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** The application's tables. Generated columns are left out: the new database computes them. */
async function tablesOf(db: PGlite): Promise<Table[]> {
    const { rows } = await db.query<Table>(`
        select c.relname as name,
               array_agg(a.attname::text order by a.attnum) as columns,
               (pg_relation_size(c.oid) / current_setting('block_size')::int)::int as pages
          from pg_class c
          join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and a.attgenerated = ''
         where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'
         group by c.oid, c.relname
         order by c.relname`);
    return rows;
}

interface Index {
    name: string;
    definition: string;
}

/** The indexes no constraint needs, which can be left out while the rows arrive. */
async function indexesOf(db: PGlite): Promise<Index[]> {
    const { rows } = await db.query<Index>(`
        select i.indexrelid::regclass::text as name, pg_get_indexdef(i.indexrelid) as definition
          from pg_index i join pg_class c on c.oid = i.indrelid
         where c.relnamespace = 'public'::regnamespace and not i.indisprimary and not i.indisunique`);
    return rows;
}

const countOf = async (db: PGlite, table: string): Promise<number> =>
    (await db.query<{ n: number }>(`select count(*)::int as n from ${quoted(table)}`)).rows[0]!.n;

/** Copies one table in pieces, and returns how many bytes crossed. */
async function copyTable(from: PGlite, to: PGlite, table: Table): Promise<number> {
    const name = quoted(table.name);
    const columns = table.columns.map(quoted).join(", ");
    let bytes = 0;
    let sinceCheckpoint = 0;
    // Emptied first: creating the schema leaves rows in `meta`, and the old ones are the true ones.
    await to.exec(`truncate ${name}`);
    for (let page = 0; page < table.pages; page += pagesPerPiece) {
        const piece = await from.query(
            `copy (select ${columns} from ${name}
                    where ctid >= '(${page},0)'::tid and ctid < '(${page + pagesPerPiece},0)'::tid)
               to '/dev/blob' with (format binary)`
        );
        const blob = piece.blob!;
        await to.query(`copy ${name} (${columns}) from '/dev/blob' with (format binary)`, [], { blob });
        bytes += blob.size;
        sinceCheckpoint += blob.size;
        if (sinceCheckpoint >= checkpointEveryBytes) {
            await to.exec("checkpoint");
            sinceCheckpoint = 0;
        }
    }
    return bytes;
}

/**
 * Copies every row of `from` into `to`, which has the same schema and nothing worth keeping in it, and
 * throws unless every table arrives with as many rows as it left with.
 *
 * `from` must have been brought up to this build's schema first (`additions`), so that `meta`, which
 * remembers what has been done to a copy, is as true of the new database as of the old one.
 *
 * Triggers are off, because what they compute is in the columns being copied. The indexes are dropped,
 * and `buildIndexes` makes them again: building a text index row by row takes several times as long as
 * building it once. A function of its own because it is the long half and needs only the new engine,
 * so the caller closes the old one first. Each engine holds some 400 MB while it is open.
 */
export async function copyRows(
    from: PGlite,
    to: PGlite
): Promise<{ rows: number; bytes: number; buildIndexes: () => Promise<void> }> {
    const tables = await tablesOf(from);
    const targets = new Map((await tablesOf(to)).map((table) => [table.name, new Set(table.columns)]));
    const indexes = await indexesOf(to);
    let rows = 0;
    let bytes = 0;
    await to.exec("set session_replication_role = replica");
    for (const index of indexes) {
        await to.exec(`drop index ${index.name}`);
    }
    for (const table of tables) {
        const target = targets.get(table.name);
        const missing = target ? table.columns.filter((column) => !target.has(column)) : table.columns;
        if (!target || missing.length > 0) {
            throw new Error(`the new database has no place for ${table.name} (${missing.join(", ")})`);
        }
        bytes += await copyTable(from, to, table);
        const [had, has] = [await countOf(from, table.name), await countOf(to, table.name)];
        if (had !== has) {
            throw new Error(`${table.name} had ${had} rows and ${has} arrived`);
        }
        rows += has;
    }
    await to.exec("set session_replication_role = default; checkpoint");
    const buildIndexes = async (): Promise<void> => {
        for (const index of indexes) {
            await to.exec(index.definition);
        }
        await to.exec("checkpoint");
    };
    return { rows, bytes, buildIndexes };
}
