import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Logger } from "../src/logger.js";
import { Sealer } from "../src/store/crypto.js";
import { LocalDatabase } from "../src/store/database.js";
import { sealedHeaderBytes } from "../src/store/sealed-fs.js";
import { tempDir } from "./harness/tmp.js";

/**
 * A local database that will not open (ADR 0041).
 *
 * 1.0.12 on Windows could not reopen any database it had written, logged only
 * `RuntimeError: Aborted()`, and **deleted** the datadir on every launch — the one copy of everything
 * the push had delivered. The cause is fixed in `sealed-fs.ts`; this is the part that makes the next
 * such bug cheap: the reason is logged, and the files are set aside rather than removed.
 */

interface Line {
    level: string;
    fields: Record<string, unknown>;
    message: string;
}

function recording(): { log: Logger; lines: Line[] } {
    const lines: Line[] = [];
    const at =
        (level: string) =>
        (fields: Record<string, unknown> | string, message?: string): void => {
            lines.push(
                typeof fields === "string"
                    ? { level, fields: {}, message: fields }
                    : { level, fields, message: message ?? "" }
            );
        };
    return { log: { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") }, lines };
}

describe("a local database that will not open", () => {
    it("says why, keeps the files aside, and drops them once a database opens again", async () => {
        const dir = tempDir("note-db-unopened-");
        const data = `${dir}/index.pgdata`;
        const aside = `${data}.unopened`;

        // Written, closed cleanly, and then one byte of the control file's sealed page flipped: the
        // tag fails, the read fails, and Postgres refuses to start — which is where its reason is.
        const key = randomBytes(32);
        const first = new LocalDatabase(dir, new Sealer(key), recording().log);
        expect(await first.open()).toEqual({ loaded: false });
        await first.close();
        const control = `${data}/global/pg_control`;
        const bytes = readFileSync(control);
        bytes[sealedHeaderBytes + 40] ^= 0xff;
        writeFileSync(control, bytes);

        const { log, lines } = recording();
        const second = new LocalDatabase(dir, new Sealer(key), log);
        expect(await second.open()).toEqual({ loaded: false });
        await second.close();

        const refused = lines.find((line) => line.message === "the local database could not be opened; starting again");
        expect(refused, JSON.stringify(lines)).toBeDefined();
        // What Postgres itself said, which the error alone never carries.
        expect((refused!.fields.postgres as string[]).join("\n")).toMatch(/FATAL|PANIC/);
        expect(refused!.fields.files).toMatchObject({ version: expect.any(Number), control: expect.any(Number) });

        // Set aside, not deleted — and a fresh database in its place.
        expect(existsSync(`${aside}/PG_VERSION`)).toBe(true);
        expect(existsSync(`${data}/PG_VERSION`)).toBe(true);

        // The next launch opens what it wrote, and the refused generation goes.
        const third = new LocalDatabase(dir, new Sealer(key), recording().log);
        expect(await third.open()).toEqual({ loaded: true });
        await third.close();
        expect(existsSync(aside)).toBe(false);
    }, 120_000);
});
