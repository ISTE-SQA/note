import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import { Sealer } from "../src/store/crypto.js";
import { LocalStore } from "../src/store/store.js";
import { byType } from "../src/store/usage.js";

/**
 * The local half of Settings → Storage (ADR 0163): what the copy holds, attributed to containers.
 *
 * Against a real store, because the attribution is a set of fixed offsets into paths three different
 * modules write — the proxy, the document sync and the file copy — and an off-by-one there is a
 * breakdown that silently files everything under "other".
 */
const log = createLogger({ level: "error", console: false });
const a = "019f0000-0000-7000-8000-00000000000a";
const b = "019f0000-0000-7000-8000-00000000000b";

let dir: string;
let store: LocalStore;

/**
 * `randomBytes` and not `Buffer.alloc`, which is the difference between a fixture and a filler.
 *
 * Since ADR 0181 the store compresses a body when that is smaller, so a kilobyte of zeroes is a row
 * of about twenty bytes — and every number below is about how much the copy is *holding*. Random
 * bytes are what a file of this size actually costs.
 */
function put(path: string, bytes: number): void {
    store.put(path, { status: 200, contentType: "application/octet-stream", body: randomBytes(bytes) });
}

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "note-usage-"));
    store = new LocalStore(join(dir, "store.sqlite"), new Sealer(Buffer.alloc(32, 7)), log);
});

afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
});

describe("LocalStore.held", () => {
    it("attributes answers, documents, logs and files to the container they belong to", () => {
        put(`/api/containers/${a}`, 10);
        put(`/api/containers/${a}/children?limit=200`, 20);
        put(`crdt:content:${a}`, 300);
        put(`crdt-log:content:${a}:1`, 4);
        put(`crdt:tree:${b}`, 50);
        put(`crdt-log:tree:${b}:7`, 6);
        put(`/api/blobs/019f0000-0000-7000-8000-0000000000ff/content?containerId=${a}`, 1000);
        put("/api/plugins/dev.note.document/assets/index-abc.js", 70);
        put("/api/containers/roots", 8);
        put("/api/containers/children?ids=x", 9);

        const held = store.held();
        const byId = new Map(held.containers.map((container) => [container.containerId, container]));

        // Sizes are what the store records, which is the sealed body — so compare against its own total.
        const total = store.size().bytes;
        const attributed =
            held.containers.reduce((sum, container) => sum + container.documentBytes + container.fileBytes, 0) +
            held.code.bytes +
            held.other.bytes;
        expect(attributed).toBe(total);

        expect([...byId.keys()].sort()).toEqual([a, b]);
        expect(byId.get(a)!.fileBytes).toBeGreaterThan(1000);
        expect(byId.get(a)!.documentBytes).toBeGreaterThan(334);
        expect(byId.get(b)!.fileBytes).toBe(0);
        expect(held.code.rows).toBe(1);
        expect(held.other.rows).toBe(2);
    });

    it("answers nothing held for an empty copy", () => {
        expect(store.held()).toEqual({ containers: [], code: { rows: 0, bytes: 0 }, other: { rows: 0, bytes: 0 } });
    });
});

describe("byType", () => {
    it("groups by the index's type, largest first, and keeps what the index does not know", () => {
        const report = byType(
            {
                containers: [
                    { containerId: a, documentBytes: 10, fileBytes: 0 },
                    { containerId: b, documentBytes: 5, fileBytes: 500 },
                    { containerId: "unknown", documentBytes: 7, fileBytes: 1 }
                ],
                code: { rows: 1, bytes: 2 },
                other: { rows: 3, bytes: 4 }
            },
            new Map([
                [a, "document"],
                [b, "file"]
            ]),
            new Date("2026-09-15T00:00:00.000Z")
        );

        expect(report.types).toEqual([
            { type: "file", containers: 1, documentBytes: 5, fileBytes: 500 },
            { type: "document", containers: 1, documentBytes: 10, fileBytes: 0 }
        ]);
        expect(report.unplaced).toEqual({ containers: 1, documentBytes: 7, fileBytes: 1 });
        expect(report.code).toEqual({ rows: 1, bytes: 2 });
        expect(report.measuredAt).toBe("2026-09-15T00:00:00.000Z");
    });
});
