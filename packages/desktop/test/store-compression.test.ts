import { encode } from "@note/compression";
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
 * The local copy stores what it can more cheaply (ADR 0005).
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

describe("large rows, off the main process", () => {
    it("compresses and seals a large body on the codec's thread, and reads it back either way", async () => {
        const body = prose(2 * 1024 * 1024);
        const path = "/api/blobs/large/content?containerId=c";
        const writing = store.putAsync(path, { status: 200, contentType: "text/plain", body });
        // Counted as held while it is being packed, so the file push does not ask for it again.
        expect(store.has(path)).toBe(true);
        expect(store.holdsAll([path])).toEqual(new Set([path]));
        await writing;

        expect((await store.getAsync(path))!.body.equals(body)).toBe(true);
        expect(store.get(path)!.body.equals(body)).toBe(true);
        store.close();
        const row = rowOf(path);
        expect(row.encoding).toBe("zstd");
        expect(row.bytes).toBeLessThan(body.length / 4);
    });

    it("keeps bytes the server sent compressed as they are, rather than compressing them again", async () => {
        const body = prose(1024 * 1024);
        const frame = encode(body, "text/plain");
        expect(frame.encoding).toBe("zstd");
        await store.putAsync("/big", { status: 200, contentType: "text/plain", body: frame.bytes, encoding: "zstd" });
        store.put("/small", {
            status: 200,
            contentType: "text/plain",
            body: encode(prose(8192), "text/plain").bytes,
            encoding: "zstd"
        });

        expect((await store.getAsync("/big"))!.body.equals(body)).toBe(true);
        expect(store.get("/small")!.body.equals(prose(8192))).toBe(true);
    });

    it("does not try to compress what the server already found not worth it", () => {
        // Compressible bytes, deliberately: `identity` from the server is a decision, not a guess.
        store.put("/decided", { status: 200, contentType: "text/plain", body: prose(8192), encoding: "identity" });
        store.close();
        expect(rowOf("/decided").encoding).toBe("identity");
    });

    it("lets neither a forget nor a newer write be overtaken by a slower write that started first", async () => {
        const body = prose(1024 * 1024);
        const forgotten = store.putAsync("/forgotten", { status: 200, contentType: "text/plain", body });
        store.forget("/forgotten");
        await forgotten;
        expect(store.get("/forgotten")).toBeUndefined();
        expect(store.has("/forgotten")).toBe(false);

        const older = store.putAsync("/raced", { status: 200, contentType: "text/plain", body });
        store.put("/raced", { status: 200, contentType: "text/plain", body: Buffer.from("newer") });
        await older;
        expect(store.get("/raced")!.body.toString()).toBe("newer");
    });
});
