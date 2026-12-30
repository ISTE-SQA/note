import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createLogger, type Logger } from "../src/logger.js";
import { Sealer } from "../src/store/crypto.js";
import { LocalDatabase } from "../src/store/database.js";
import { schema, schemaVersion, settings } from "../src/store/database-engine.js";
import { majorOf, previousEngine, previousMajor } from "../src/store/engine-move.js";
import { SealedFilesystem } from "../src/store/sealed-fs.js";
import { tempDir } from "./harness/tmp.js";

/**
 * A copy written by the PostgreSQL major version before this one (ADR 0041).
 *
 * Every installation has one on the day the engine changes, and the rows in it are never sent again,
 * so what is proved here is that all of them are still there afterwards — and that an app that ends
 * in the middle, or a disk that fills, leaves the old copy as it was.
 */
const log = createLogger({ level: "error", console: false });
const rows = 3_000;

/** A sealed directory the previous engine wrote, with something in every table the copy is made of. */
async function written(dir: string, key: Buffer): Promise<void> {
    const db = await previousEngine(new SealedFilesystem(`${dir}/index.pgdata`, new Sealer(key)), settings, undefined);
    await db.waitReady;
    await db.exec(schema);
    await db.exec(`
        insert into meta (key, value) values ('schema', '${schemaVersion}'), ('watermark', '42');
        insert into container_filter_field (type, paths) values ('mail', '{from.name}');
        insert into container (id, type, title, sort_key, config, complete, created_at, updated_at, rev)
            select ('00000000-0000-7000-8000-' || lpad(n::text, 12, '0'))::uuid, 'mail', 'Letter ' || n, 'k' || n,
                   '{"from": {"name": "Sender ' || n || '"},  "b": 1, "a": null}', true,
                   timestamptz '2026-01-02 03:04:05.678901+00', '-infinity', n
              from generate_series(1, ${rows}) n;
        update container set deleted_at = now() where rev % 10 = 0;
        delete from container where rev % 7 = 0;
        insert into search_document (container_id, type, title, body, updated_at)
            select id, type, title, 'straße frotchmandel' || rev, updated_at from container;
        insert into container_text (container_id, text, truncated)
            select id, repeat(md5(id::text), 2000), false from container where rev <= 200;
        insert into container_blob (container_id, blob_id, position, body)
            select id, gen_random_uuid(), 0, E'tab\\there \\\\ "quote" \\n line' from container;
        insert into container_blob_listed (container_id) select id from container;
    `);
    await db.close();
}

const tables = ["container", "container_blob", "container_blob_listed", "container_filter_field", "container_text"];

/** Every row of every table as text, hashed, so two databases can be compared without holding either. */
async function contents(query: (text: string) => Promise<{ h: string }[]>): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const table of [...tables, "search_document", "meta"]) {
        const [row] = await query(
            `select count(*) || ':' || md5(string_agg(t::text, '|' order by t::text collate "C")) as h from ${table} t`
        );
        out[table] = row!.h;
    }
    return out;
}

async function contentsBefore(dir: string, key: Buffer): Promise<Record<string, string>> {
    const db = await previousEngine(new SealedFilesystem(`${dir}/index.pgdata`, new Sealer(key)), settings, undefined);
    const found = await contents(async (text) => (await db.query<{ h: string }>(text)).rows);
    await db.close();
    return found;
}

const major = (dir: string, key: Buffer): number | undefined =>
    majorOf(new SealedFilesystem(`${dir}/index.pgdata`, new Sealer(key)));

function recording(): { log: Logger; messages: string[] } {
    const messages: string[] = [];
    const at = (fields: Record<string, unknown> | string, message?: string): void => {
        messages.push(typeof fields === "string" ? fields : (message ?? ""));
    };
    return { log: { debug: at, info: at, warn: at, error: at }, messages };
}

describe("a copy written by the previous engine", () => {
    it("is moved with every row, finds what it found, and is opened by the new engine from then on", async () => {
        const dir = tempDir("note-engine-move-");
        const key = randomBytes(32);
        await written(dir, key);
        const before = await contentsBefore(dir, key);
        expect(major(dir, key)).toBe(previousMajor);

        const first = new LocalDatabase(dir, new Sealer(key), log);
        expect(await first.open()).toEqual({ loaded: true });
        expect(await contents((text) => first.query(text))).toEqual(before);
        // The indexes came back, and the triggers are on again: a write still computes the filter text.
        const indexes = await first.query<{ name: string }>(
            "select indexname as name from pg_indexes where schemaname = 'public' order by 1"
        );
        const fresh = new LocalDatabase(tempDir("note-engine-fresh-"), new Sealer(key), log);
        await fresh.open();
        expect(indexes).toEqual(
            await fresh.query("select indexname as name from pg_indexes where schemaname = 'public' order by 1")
        );
        await fresh.close();
        await first.write("update container set title = 'Renamed' where rev = 1");
        expect(await first.query("select filter_text from container where rev = 1")).toEqual([
            { filter_text: "Renamed\nSender 1" }
        ]);
        expect(
            await first.query("select title from search_document where tsv @@ to_tsquery('simple', 'frotchmandel11')")
        ).toEqual([{ title: "Letter 11" }]);
        await first.close();

        expect(major(dir, key)).toBe(previousMajor + 1);
        expect(existsSync(`${dir}/index.pgdata.replaced`)).toBe(false);
        expect(existsSync(`${dir}/index.pgdata.next`)).toBe(false);

        const { log: said, messages } = recording();
        const second = new LocalDatabase(dir, new Sealer(key), said);
        expect(await second.open()).toEqual({ loaded: true });
        expect(await second.query("select title from container where rev = 1")).toEqual([{ title: "Renamed" }]);
        await second.close();
        expect(messages).not.toContain("moved the local database to the new engine");
    }, 120_000);

    it("starts over when the app ended between the two renames, or half way through the copying", async () => {
        const dir = tempDir("note-engine-interrupted-");
        const key = randomBytes(32);
        await written(dir, key);
        const before = await contentsBefore(dir, key);
        renameSync(`${dir}/index.pgdata`, `${dir}/index.pgdata.replaced`);
        mkdirSync(`${dir}/index.pgdata.next/base`, { recursive: true });
        writeFileSync(`${dir}/index.pgdata.next/PG_VERSION`, "half of a database");

        const database = new LocalDatabase(dir, new Sealer(key), log);
        expect(await database.open()).toEqual({ loaded: true });
        expect(await contents((text) => database.query(text))).toEqual(before);
        await database.close();
        expect(major(dir, key)).toBe(previousMajor + 1);
    }, 120_000);

    it("goes on with the old engine when the move fails, and moves at the next launch", async () => {
        const dir = tempDir("note-engine-failed-");
        const key = randomBytes(32);
        await written(dir, key);
        // A table this build knows nothing about: there is nowhere to put its rows, so nothing moves.
        const old = await previousEngine(
            new SealedFilesystem(`${dir}/index.pgdata`, new Sealer(key)),
            settings,
            undefined
        );
        await old.exec("create table stranger (id int); insert into stranger values (1)");
        await old.close();

        const { log: said, messages } = recording();
        const database = new LocalDatabase(dir, new Sealer(key), said);
        expect(await database.open()).toEqual({ loaded: true });
        expect(messages).toContain("could not move the local database to the new engine; using the old one");
        await database.write("update container set title = 'Still here' where rev = 1");
        await database.exec("drop table stranger");
        await database.close();
        expect(major(dir, key)).toBe(previousMajor);

        const next = new LocalDatabase(dir, new Sealer(key), log);
        expect(await next.open()).toEqual({ loaded: true });
        expect(await next.query("select title from container where rev = 1")).toEqual([{ title: "Still here" }]);
        await next.close();
        expect(major(dir, key)).toBe(previousMajor + 1);
    }, 120_000);
});
