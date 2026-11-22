import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { createLogger } from "../src/logger.js";
import { Sealer } from "../src/store/crypto.js";
import { LocalDatabase } from "../src/store/database.js";

/**
 * Moving a copy off the checkpoint it was written as, and onto the disk (ADR 0041).
 *
 * Every installation in the wild holds `index.pglite`: the whole database, gzipped and sealed as one
 * value. It **cannot** simply be dropped — since ADR 0103 the push writes rows straight into this
 * database and nothing re-fetches them, so discarding it silently loses the copy of everything the
 * socket delivered. So the first launch after the upgrade loads that dump onto the sealing filesystem
 * and deletes it only once the result has opened and answered.
 */
const log = createLogger({ level: "error", console: false });

let dir: string;
let key: Buffer;

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "note-dbmove-"));
    key = randomBytes(32);
});

afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
});

const sealer = (): Sealer => new Sealer(key);

/** The schema version the current build writes, asked of a database rather than written down here. */
async function currentSchema(): Promise<string> {
    const probe = mkdtempSync(join(tmpdir(), "note-dbprobe-"));
    const database = new LocalDatabase(probe, sealer(), log);
    await database.open();
    const rows = await database.query<{ value: string }>("select value from meta where key = 'schema'");
    await database.close();
    rmSync(probe, { recursive: true, force: true });
    return rows[0]!.value;
}

/**
 * A checkpoint in the old shape: an in-memory PGlite, dumped, gzipped by `dumpDataDir` and sealed.
 *
 * Its tables are the few this test reads rather than the whole projection — what is being proved is
 * that the bytes cross over, are readable afterwards, and that the old file is then gone.
 *
 * The exception is whatever `additions` in `database.ts` reaches: those statements run against a
 * checkpoint the moment it opens, and one of them failing is not a failed statement but a **discarded
 * copy** — `bringUp` treats a database it cannot bring up to date as unusable and starts again, which
 * is right for a real installation and silently turns this test into one about an empty database. So
 * the columns those statements name are here, minimal but present, exactly as a real checkpoint has
 * them (ADR 0184 added the source dates to that list, and ADR 0066 the vector it rebuilds with the path,
 * which needs the parent and the old vector to be there to walk and drop; the filter text's trigram
 * index needs `pg_trgm`, which every checkpoint since schema 4 has created, and its trigger names the
 * columns it is computed from; the listing indexes of be48374d are partial on `complete` and
 * `deleted_at` and keyed by `sort_key`).
 */
async function legacyDump(rows: { id: string; title: string }[]): Promise<Buffer> {
    const old = new PGlite({ extensions: { pg_trgm } });
    await old.waitReady;
    await old.exec(`
        create extension if not exists pg_trgm;
        create table meta (key text primary key, value text not null);
        create table container (
            id uuid primary key,
            parent_id uuid,
            type text not null default 'document',
            title text not null default '',
            sort_key text not null default '',
            config text,
            link_to uuid,
            complete boolean not null default false,
            created_at timestamptz not null default now(),
            updated_at timestamptz not null default now(),
            deleted_at timestamptz
        );
        create table search_document (
            container_id uuid primary key,
            title text not null default '',
            body text not null default '',
            tsv tsvector generated always as (to_tsvector('simple', title || ' ' || body)) stored,
            updated_at timestamptz not null default '-infinity'
        );
    `);
    await old.query("insert into meta (key, value) values ('schema', $1)", [await currentSchema()]);
    for (const row of rows) {
        await old.query("insert into container (id, title) values ($1, $2)", [row.id, row.title]);
    }
    const dumped = await old.dumpDataDir();
    await old.close();
    return Buffer.from(await dumped.arrayBuffer());
}

describe("a copy written as a checkpoint", () => {
    it("moves onto the disk, keeps its rows, and leaves the checkpoint behind", async () => {
        const nonsense = "zibbleprobe frotchmandel";
        writeFileSync(
            join(dir, "index.pglite"),
            sealer().seal(await legacyDump([{ id: "019f0000-0000-7000-8000-00000000000a", title: nonsense }]))
        );

        const database = new LocalDatabase(dir, sealer(), log);
        // `loaded` is what tells the projection not to harvest the response cache over the top.
        expect((await database.open()).loaded).toBe(true);
        const rows = await database.query<{ title: string }>("select title from container");
        expect(rows.map((row) => row.title)).toEqual([nonsense]);
        await database.close();

        expect(existsSync(join(dir, "index.pglite"))).toBe(false);
        expect(statSync(join(dir, "index.pgdata")).isDirectory()).toBe(true);

        // And the rows are still there on the launch after the migration, from the directory alone.
        const again = new LocalDatabase(dir, sealer(), log);
        expect((await again.open()).loaded).toBe(true);
        expect((await again.query<{ title: string }>("select title from container")).length).toBe(1);
        await again.close();

        // The whole reason for the exercise: what it wrote is sealed.
        const bytes: Buffer[] = [];
        const walk = (at: string): void => {
            for (const entry of readdirSync(at)) {
                const path = join(at, entry);
                if (statSync(path).isDirectory()) {
                    walk(path);
                } else {
                    bytes.push(readFileSync(path));
                }
            }
        };
        walk(join(dir, "index.pgdata"));
        expect(Buffer.concat(bytes).includes(Buffer.from(nonsense, "utf8"))).toBe(false);
    }, 120_000);

    it("starts again when the checkpoint will not unseal, and does not keep it", async () => {
        writeFileSync(join(dir, "index.pglite"), Buffer.from("written by another key"));
        const database = new LocalDatabase(dir, sealer(), log);
        expect((await database.open()).loaded).toBe(false);
        // Usable rather than broken: this is a cache, and the harvest fills it again.
        await database.write("insert into meta (key, value) values ('x', 'y')");
        expect(await database.query("select value from meta where key = 'x'")).toHaveLength(1);
        await database.close();
        expect(existsSync(join(dir, "index.pglite"))).toBe(false);
    }, 120_000);
});
