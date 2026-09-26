import { randomBytes } from "node:crypto";
import type * as NodeFs from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { Sealer } from "../src/store/crypto.js";
import { SealedFilesystem } from "../src/store/sealed-fs.js";
import { tempDir } from "./harness/tmp.js";

/**
 * The local database on a disk that reports modes **the way Windows does** (ADR 0041).
 *
 * libuv builds `st_mode` on Windows out of file attributes: `0o666` for anything writable, `0o444`
 * for anything read-only, and never an execute bit — on a directory either. Emscripten, under PGlite,
 * enforces permissions from those modes, and a directory without an execute bit cannot be looked
 * into. So on the user's machine every launch that found a database died in Postgres's startup with
 * `PANIC: could not open file "global/pg_control": Permission denied`, surfaced as a bare
 * `RuntimeError: Aborted()`, and the copy was thrown away and rebuilt.
 *
 * This file makes this machine's `statSync` answer as Windows would, for everything the filesystem
 * under test asks about, and then does what a second launch does: opens a datadir a previous
 * process wrote. A mock of `node:fs` is module-wide, which is why this is its own file.
 */

vi.mock("node:fs", async (importOriginal) => {
    const actual = await importOriginal<typeof NodeFs>();
    const windows = ((...args: Parameters<typeof actual.statSync>) => {
        const stats = actual.statSync(...args);
        if (stats && typeof stats === "object" && "mode" in stats) {
            // S_IFMT kept, permissions as libuv's `fs__stat_assign_statbuf` reports a writable file.
            (stats as { mode: number }).mode = (Number(stats.mode) & 0o170000) | 0o666;
        }
        return stats;
    }) as typeof actual.statSync;
    return { ...actual, default: { ...actual, statSync: windows }, statSync: windows };
});

describe("a database written by an earlier launch, on Windows", () => {
    it("opens, rather than aborting on a directory it may not look into", async () => {
        const root = join(tempDir("note-sealedfs-windows-"), "pg");
        const key = randomBytes(32);

        const first = new PGlite({ fs: new SealedFilesystem(root, new Sealer(key)) });
        await first.waitReady;
        await first.exec("create table note (id int primary key, body text)");
        await first.exec("insert into note select g, 'body ' || g from generate_series(1, 300) g");
        await first.close();

        const fs = new SealedFilesystem(root, new Sealer(key));
        const again = new PGlite({ fs });
        try {
            await again.waitReady;
        } catch (error) {
            // What Postgres said is the diagnosis; the abort alone says nothing.
            throw new Error(`${String(error)}\n${fs.output().join("\n")}`, { cause: error });
        }
        expect((await again.query<{ n: number }>("select count(*)::int as n from note")).rows[0]!.n).toBe(300);
        await again.close();
    }, 120_000);

    it("keeps what Postgres said, which is the only reason an abort ever has", async () => {
        // A datadir whose control file is not a sealed file of this key: Postgres refuses it with a
        // message on standard error, and PGlite drops that message unless it is in debug mode.
        const root = join(tempDir("note-sealedfs-output-"), "pg");
        const first = new PGlite({ fs: new SealedFilesystem(root, new Sealer(randomBytes(32))) });
        await first.waitReady;
        await first.close();

        const fs = new SealedFilesystem(root, new Sealer(randomBytes(32)));
        const stranger = new PGlite({ fs });
        await expect(stranger.waitReady).rejects.toThrow();
        expect(fs.output().join("\n")).toMatch(/FATAL:.*postgresql\.conf/);
        await fs.closeFs();
    }, 120_000);
});
