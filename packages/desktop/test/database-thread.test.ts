import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Logger } from "../src/logger.js";
import { Sealer } from "../src/store/crypto.js";
import { LocalDatabase } from "../src/store/database.js";
import { rangesOf } from "../src/store/warm.js";
import { sealedHeaderBytes, sealedSlotBytes } from "../src/store/sealed-fs.js";
import { tempDir } from "./harness/tmp.js";
import { newRequestCost, requestCost } from "../src/request-cost.js";

/**
 * The local database on its own thread (`database.ts`).
 *
 * Every other suite runs the engine inline, because what they test is what the database answers. This
 * one runs the thread the app runs, and tests what only the thread can get wrong: a row, an error or
 * a log line crossing between threads, and a close that a blocked main thread can wait for.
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

const id = "01a00000-0000-7000-8000-000000000001";

describe("the local database on a thread", () => {
    it("answers as the inline one does, and says so in the log", async () => {
        const dir = tempDir("note-db-thread-");
        const key = randomBytes(32);
        const { log, lines } = recording();
        const database = new LocalDatabase(dir, new Sealer(key), log, { thread: true });

        await expect(database.open()).resolves.toEqual({ loaded: false });
        await database.write("insert into container (id, type, title, updated_at) values ($1, $2, $3, $4)", [
            id,
            "document",
            "Thread",
            new Date("2026-09-23T10:00:00.000Z")
        ]);
        const rows = await database.query<{ id: string; title: string; updated_at: Date }>(
            "select id, title, updated_at from container"
        );
        expect(rows).toEqual([{ id, title: "Thread", updated_at: new Date("2026-09-23T10:00:00.000Z") }]);
        // A Date that crossed as a Date, not as the string a JSON bridge would have made of it.
        expect(rows[0]!.updated_at).toBeInstanceOf(Date);

        // An error keeps what Postgres said about it, not only its message.
        const refused = await database.query("select * from no_such_table").catch((error: unknown) => error);
        expect(refused).toBeInstanceOf(Error);
        expect((refused as Error).message).toContain("no_such_table");
        expect((refused as Error & { code?: string }).code).toBe("42P01");

        const up = lines.find((line) => line.message === "the local database is up");
        expect(up?.fields.loaded).toBe(false);
        await database.close();
        await expect(database.query("select 1")).rejects.toThrow("never opened");
    });

    /*
     * A read the window waits on used to queue behind every statement the walk and the catch-up had
     * already sent: 0.6–2.4 s for a level of a chat on the phone, with the main loop free (2026-10-23).
     */
    it("runs a waiting request's statement ahead of the background's, and says what it cost", async () => {
        const dir = tempDir("note-db-thread-");
        const database = new LocalDatabase(dir, new Sealer(randomBytes(32)), recording().log, { thread: true });
        await database.open();
        await database.write("create table busy (n int)");

        const order: string[] = [];
        const background = Array.from({ length: 200 }, (_, n) =>
            database.write("insert into busy (n) values ($1)", [n]).then(() => order.push(`write ${n}`))
        );
        const cost = newRequestCost();
        const read = requestCost.run(cost, () =>
            database.query<{ count: number }>("select count(*)::int as count from busy").then((rows) => {
                order.push("read");
                return rows;
            })
        );
        const [rows] = await read;
        await Promise.all(background);

        // Without going ahead the read would come 201st. The worker starts on the writes while the
        // rest of the 201 messages are still arriving, so how many run before the read even reaches it
        // depends on the machine's load: CI once ran exactly 10 (2026-12-15).
        expect(order.indexOf("read")).toBeLessThan(50);
        expect(rows!.count).toBeLessThan(50);
        expect(cost.statements).toBe(1);
        expect(cost.db).toBeGreaterThan(0);
        expect(cost.dbRun).toBeGreaterThan(0);
        expect(cost.dbRun).toBeLessThanOrEqual(cost.db);
        await database.close();
    });

    /*
     * Run straight from its timer, a checkpoint held the thread where no queue could see it, and an
     * overdue one fires the moment Android thaws the app — when a tapped notification's reads arrive
     * (2026-11-24). Queued behind them, it is counted like any background statement.
     */
    it("checkpoints from its background queue, and says how long a statement took to reach it", async () => {
        const dir = tempDir("note-db-thread-");
        const { log, lines } = recording();
        const database = new LocalDatabase(dir, new Sealer(randomBytes(32)), log, {
            thread: true,
            checkpointAfterMs: 20
        });
        await database.open();
        await database.write("create table busy (n int)");
        await database.write("insert into busy (n) values (1)");

        const deadline = Date.now() + 10_000;
        while (!lines.some((line) => line.message === "checkpointed the local database") && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(lines.map((line) => line.message)).toContain("checkpointed the local database");

        const cost = newRequestCost();
        await requestCost.run(cost, () => database.query("select count(*) from busy"));
        expect(cost.dbDeliver).toBeGreaterThanOrEqual(0);
        expect(cost.dbDeliver).toBeLessThanOrEqual(cost.db);
        await database.close();
    }, 30_000);

    it("lets work a request left running wait its turn like any other", async () => {
        const dir = tempDir("note-db-thread-");
        const database = new LocalDatabase(dir, new Sealer(randomBytes(32)), recording().log, { thread: true });
        await database.open();
        await database.write("create table busy (n int)");

        const order: string[] = [];
        const background = Array.from({ length: 50 }, (_, n) =>
            database.write("insert into busy (n) values ($1)", [n]).then(() => order.push(`write ${n}`))
        );
        const cost = { ...newRequestCost(), done: true };
        await requestCost.run(cost, () => database.query("select 1").then(() => order.push("read")));
        await Promise.all(background);

        expect(order.indexOf("read")).toBe(50);
        await database.close();
    });

    it("opens what it closed, clean, and warms what that open read", async () => {
        const dir = tempDir("note-db-thread-");
        const key = randomBytes(32);
        const first = new LocalDatabase(dir, new Sealer(key), recording().log, { thread: true });
        await first.open();
        await first.write("insert into container (id, type) values ($1, 'document')", [id]);
        await first.close();

        const second = recording();
        const again = new LocalDatabase(dir, new Sealer(key), second.log, { thread: true });
        await expect(again.open()).resolves.toEqual({ loaded: true });
        await again.close();
        expect(existsSync(join(dir, "index.warm"))).toBe(true);
        const list = JSON.parse(readFileSync(join(dir, "index.warm"), "utf8")) as Record<string, number[]>;
        expect(Object.keys(list)).toContain("global/pg_control");

        const third = recording();
        const once = new LocalDatabase(dir, new Sealer(key), third.log, { thread: true });
        await once.open();
        expect((await once.query<{ id: string }>("select id from container")).map((row) => row.id)).toEqual([id]);
        await once.close();
        const up = third.lines.find((line) => line.message === "the local database is up")!;
        expect(up.fields.unclean).toBe(false);
        expect((up.fields.warmed as { files: number }).files).toBeGreaterThan(0);
    });

    it("lets a blocked thread wait for the close, which is all Windows leaves time for", async () => {
        const dir = tempDir("note-db-thread-");
        const key = randomBytes(32);
        const database = new LocalDatabase(dir, new Sealer(key), recording().log, { thread: true });
        await database.open();
        await database.write("insert into container (id, type) values ($1, 'document')", [id]);

        // What an open database leaves on disk, and what makes the next open replay if it is still there.
        expect(existsSync(join(dir, "index.pgdata", "postmaster.pid"))).toBe(true);

        // Not awaited: `session-end` returns, and Windows ends the process. This thread waits instead.
        void database.close();
        expect(database.waitClosed(10_000)).toBe(true);

        // Closed as a clean shutdown closes, so nothing is left for the next open to replay.
        expect(existsSync(join(dir, "index.pgdata", "postmaster.pid"))).toBe(false);
        const { log, lines } = recording();
        const again = new LocalDatabase(dir, new Sealer(key), log, { thread: true });
        await again.open();
        await again.close();
        expect(lines.find((line) => line.message === "the local database is up")?.fields.unclean).toBe(false);
    });
});

describe("the warm-up's ranges", () => {
    it("reads the header and each run of blocks once", () => {
        const slot = (index: number): number => sealedHeaderBytes + index * sealedSlotBytes;
        expect(rangesOf([])).toEqual([[0, sealedHeaderBytes]]);
        expect(rangesOf([0, 1, 2])).toEqual([[0, slot(3)]]);
        expect(rangesOf([5, 3, 4, 9])).toEqual([
            [0, sealedHeaderBytes],
            [slot(3), 3 * sealedSlotBytes],
            [slot(9), sealedSlotBytes]
        ]);
    });
});
