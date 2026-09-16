import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import { Sealer } from "../src/store/crypto.js";
import { LocalStore } from "../src/store/store.js";

/**
 * The local copy stores what it can more cheaply (ADR 0176).
 *
 * Against a real store on a real file, because the two things that could go wrong here are both
 * invisible in a double: the order of compressing and sealing — sealed bytes do not compress, so
 * getting it the wrong way round costs nothing and saves nothing, and looks identical from outside —
 * and the `alter table` that has to run on a database written before the column existed.
 */
const log = createLogger({ level: "error", console: false });

/** Prose, so it compresses the way a JSON listing or a text file does. */
const prose = (bytes: number) => {
    const line = "The quarterly report is attached; please review it before Thursday.\n";
    return Buffer.from(line.repeat(Math.ceil(bytes / line.length))).subarray(0, bytes);
};

let dir: string;
let file: string;
let store: LocalStore;

function rowOf(path: string): { bytes: number; encoding: string } {
    const db = new DatabaseSync(file);
    try {
        return db.prepare("select bytes, encoding from response where path = ?").get(path) as {
            bytes: number;
            encoding: string;
        };
    } finally {
        db.close();
    }
}

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "note-store-compression-"));
    file = join(dir, "store.sqlite");
    store = new LocalStore(file, new Sealer(Buffer.alloc(32, 7)), log);
});

afterEach(() => {
    // Several of these close the store mid-test to read the file with a second connection — there is
    // one connection per copy by design, and a second one opened while a transaction is live is
    // refused. Closing twice is not.
    try {
        store.close();
    } catch {
        // Already closed by the test.
    }
    rmSync(dir, { recursive: true, force: true });
});

describe("LocalStore compression", () => {
    it("stores a compressible body smaller and gives back exactly what went in", () => {
        const body = prose(8192);
        store.put("/api/containers/x/text", { status: 200, contentType: "application/json", body });
        store.close();

        const row = rowOf("/api/containers/x/text");
        expect(row.encoding).toBe("zstd");
        expect(row.bytes).toBeLessThan(body.byteLength / 2);

        store = new LocalStore(file, new Sealer(Buffer.alloc(32, 7)), log);
        const back = store.get("/api/containers/x/text");
        expect(back).toBeDefined();
        expect(back!.body.equals(body)).toBe(true);
        expect(back!.contentType).toBe("application/json");
    });

    it("leaves a PNG alone, and leaves random bytes alone too", () => {
        // The first is the denylist — the bytes are never looked at. The second is the threshold:
        // they are looked at, they do not compress, and the file is stored as it arrived.
        const png = prose(8192);
        const noise = randomBytes(8192);
        store.put("/api/blobs/a/content?containerId=c", { status: 200, contentType: "image/png", body: png });
        store.put("/api/blobs/b/content?containerId=c", {
            status: 200,
            contentType: "application/octet-stream",
            body: noise
        });
        store.close();

        expect(rowOf("/api/blobs/a/content?containerId=c").encoding).toBe("identity");
        expect(rowOf("/api/blobs/b/content?containerId=c").encoding).toBe("identity");

        store = new LocalStore(file, new Sealer(Buffer.alloc(32, 7)), log);
        expect(store.get("/api/blobs/a/content?containerId=c")!.body.equals(png)).toBe(true);
        expect(store.get("/api/blobs/b/content?containerId=c")!.body.equals(noise)).toBe(true);
    });

    it("compresses before sealing rather than after", () => {
        // The check that the order is the working one. Sealed output is indistinguishable from
        // random, so a store that sealed first would find nothing to compress and would write a row
        // no smaller than the body — while behaving correctly in every other respect.
        const body = prose(16 * 1024);
        store.put("/api/containers/y/text", { status: 200, contentType: "application/json", body });
        store.close();
        expect(rowOf("/api/containers/y/text").bytes).toBeLessThan(body.byteLength / 4);
    });

    it("opens a store written before the encoding column existed", () => {
        // What an installed app's file looks like: the old schema, with rows in it. The column is
        // added on open and those rows read back as what they are.
        store.close();
        rmSync(file, { force: true });
        const old = new DatabaseSync(file);
        old.exec(`create table if not exists response (
            path text primary key,
            status integer not null,
            content_type text not null,
            body blob not null,
            bytes integer not null,
            fetched_at integer not null,
            used_at integer not null
        ) strict;`);
        const sealer = new Sealer(Buffer.alloc(32, 7));
        const body = prose(4096);
        const sealed = sealer.seal(body);
        old.prepare(
            "insert into response (path, status, content_type, body, bytes, fetched_at, used_at) values (?,?,?,?,?,?,?)"
        ).run(
            "/api/containers/legacy",
            200,
            sealer.seal("application/json").toString("base64"),
            sealed,
            sealed.length,
            1,
            1
        );
        old.close();

        store = new LocalStore(file, sealer, log);
        const back = store.get("/api/containers/legacy");
        expect(back).toBeDefined();
        expect(back!.body.equals(body)).toBe(true);

        // And the reopened store compresses what it writes from here on.
        store.put("/api/containers/fresh", { status: 200, contentType: "application/json", body });
        store.close();
        expect(rowOf("/api/containers/fresh").encoding).toBe("zstd");
        expect(rowOf("/api/containers/legacy").encoding).toBe("identity");
    });
});
