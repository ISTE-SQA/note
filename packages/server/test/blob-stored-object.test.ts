import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import type { BlobRow } from "../src/db/schema.js";
import type { Logger } from "../src/logger.js";
import type { BlobStorage } from "../src/blobs/storage.js";
import { StoredObjects } from "../src/blobs/stored-object.js";

/**
 * The duplicate comparison answers only once the whole upload is in (security review 2026-12-14, L18).
 *
 * It used to stop at the first byte that differed, so the request ended at once on a wrong byte and
 * waited on a right one — a byte-at-a-time oracle on any file whose digest one knew.
 */
const file = Buffer.from("the stored file, which somebody else uploaded");

function objects(): StoredObjects {
    const storage = {
        head: async () => ({ size: file.length, contentType: "text/plain" }),
        read: async () => ({ body: Readable.from([file.subarray(0, 10), file.subarray(10)]) })
    } as unknown as BlobStorage;
    const log = { error: () => undefined, warn: () => undefined } as unknown as Logger;
    return new StoredObjects(storage, log);
}

const row = {
    id: "blob",
    storageKey: "blobs/aa/bb/x",
    encoding: "identity",
    size: file.length,
    storedSize: null,
    sha256: createHash("sha256").update(file).digest("hex")
} as unknown as BlobRow;

/** An upload that sends `first`, then waits for `release()` before sending `rest`. */
function heldUpload(first: Buffer, rest: Buffer): { body: Readable; release: () => void } {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    async function* chunks() {
        yield first;
        await gate;
        yield rest;
    }
    return { body: Readable.from(chunks()), release };
}

describe("comparing an upload with the stored file", () => {
    it("does not answer at a wrong first byte while the rest of the upload is still arriving", async () => {
        const wrong = Buffer.from(file);
        wrong[0] = 0x58;
        const { body, release } = heldUpload(wrong.subarray(0, 1), wrong.subarray(1));
        let settled = false;
        const answer = objects()
            .matchesStoredObject(row, body)
            .finally(() => {
                settled = true;
            });
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(settled).toBe(false);
        release();
        expect(await answer).toBe(false);
    });

    it("accepts the same file however it is cut into chunks", async () => {
        const { body, release } = heldUpload(file.subarray(0, 3), file.subarray(3));
        release();
        expect(await objects().matchesStoredObject(row, body)).toBe(true);
    });

    it("refuses a prefix of the file, and the file with more after it", async () => {
        const prefix = Readable.from([file.subarray(0, file.length - 1)]);
        expect(await objects().matchesStoredObject(row, prefix)).toBe(false);
        const longer = Readable.from([file, Buffer.from("!")]);
        expect(await objects().matchesStoredObject(row, longer)).toBe(false);
    });
});
