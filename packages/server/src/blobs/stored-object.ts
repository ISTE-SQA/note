import { decompressStream, parseRange, sliceStream } from "@note/compression";
import { createHash } from "node:crypto";
import type { Readable } from "node:stream";
import type { BlobRow } from "../db/schema.js";
import type { Logger } from "../logger.js";
import type { BlobStorage } from "./storage.js";

/**
 * Reading what the bucket holds for a blob row: the file as it was uploaded whatever encoding it is
 * stored in, the whole of it in memory for an extractor, and the byte-for-byte comparisons that stand
 * between a matching digest and trusting it.
 *
 * A module of its own because serving, uploading, extracting and compacting all read the object
 * through the one place the `encoding` column is acted on, and none of them needs to know how.
 */
export class StoredObjects {
    constructor(
        private readonly storage: BlobStorage,
        private readonly log: Logger
    ) {}

    /**
     * The bytes of a blob as the file they are, whatever the object in the bucket holds (ADR 0005).
     *
     * The one place the `encoding` column is acted on. An `identity` row is the store's own answer,
     * untouched — including the `Range`, which `BlobStorage` hands over without interpreting, because
     * the store already knows how to answer one and a second opinion about that header is a bug
     * waiting to happen.
     *
     * A compressed row cannot work that way: there is no seeking into a zstd frame, so this process
     * has to do the ranging. It decompresses as a stream and slices the window out of it as it goes
     * — never assembling the object — and everything it reports is computed from the row, because the
     * row knows the length of the *file* and the store only knows the length of what it is holding.
     *
     * A range this cannot answer becomes the whole body with a 200. That is allowed — a server may
     * ignore `Range` — and it is the only honest alternative to guessing at a header's meaning.
     */
    async openStored(
        row: BlobRow,
        range?: string
    ): Promise<{ body: Readable; contentLength?: number; contentRange?: string }> {
        if (row.encoding === "identity") {
            const object = await this.storage.read(row.storageKey, range);
            return {
                body: object.body,
                ...(object.contentLength !== undefined && { contentLength: object.contentLength }),
                ...(object.contentRange !== undefined && { contentRange: object.contentRange })
            };
        }

        const wanted = range ? parseRange(range, row.size) : undefined;
        const stored = await this.storage.read(row.storageKey);
        const plain = stored.body.pipe(decompressStream());
        if (!wanted) {
            return { body: plain, contentLength: row.size };
        }
        return {
            body: plain.pipe(sliceStream(wanted.start, wanted.end)),
            contentLength: wanted.end - wanted.start + 1,
            contentRange: `bytes ${wanted.start}-${wanted.end}/${row.size}`
        };
    }

    /** {@link matchesStoredObject} for bytes the platform already holds in memory. */
    async matchesStoredBytes(row: BlobRow, bytes: Uint8Array): Promise<boolean> {
        // Through `openStored`, so the comparison is between the file and the file rather than
        // between the file and whatever encoding it happens to be stored in.
        const stored = await this.openStored(row);
        const chunks: Buffer[] = [];
        try {
            for await (const chunk of stored.body) {
                chunks.push(Buffer.from(chunk as Uint8Array));
            }
        } finally {
            stored.body.destroy();
        }
        return Buffer.concat(chunks).equals(Buffer.from(bytes));
    }

    /**
     * Whether an incoming upload is, byte for byte, the object already stored under this digest.
     *
     * Read in lockstep rather than buffered, so neither file is held in memory — and **answered only
     * at the end** (security review 2026-12-14, L18). The comparison used to stop at the first byte
     * that differed, so a wrong byte ended the request at once and a right one waited for the next:
     * anyone holding a digest could read a small file out of the instance a byte at a time. Now the
     * whole upload is read and hashed whatever it holds, up to the file's length, and only then is
     * anything decided. Longer than the file is refused as soon as it is, which says nothing the
     * uploader did not already know.
     */
    async matchesStoredObject(row: BlobRow, body: Readable): Promise<boolean> {
        // What the *object* should weigh, which is not what the file weighs once it has been
        // compacted (ADR 0005). Comparing the store's answer against `row.size` for a compressed row
        // would call every compacted blob corrupt and refuse every re-upload of one.
        const expected = storedBytes(row);
        if (expected > 0) {
            // A length that disagrees is a different file, and knowing that costs nothing.
            const head = await this.storage.head(row.storageKey).catch(() => undefined);
            if (head && head.size !== expected) {
                this.log.error({ blobId: row.id }, "the stored object's length disagrees with its row");
                return false;
            }
        }
        const stored = await this.openStored(row);
        try {
            return await sameFile(body, stored.body, row);
        } finally {
            stored.body.destroy();
            body.destroy();
        }
    }

    /**
     * The whole object in memory, for an extractor that needs random access to it. Assembled into a
     * plain `Uint8Array` rather than a `Buffer`: pdfjs refuses a Buffer outright, because a Node view
     * over a pooled allocation is exactly the shape that has historically been transferred to a worker
     * and taken the rest of the pool with it.
     */
    async readAll(row: BlobRow): Promise<Uint8Array> {
        const chunks: Uint8Array[] = [];
        let total = 0;
        const { body } = await this.openStored(row);
        for await (const chunk of body as AsyncIterable<Uint8Array>) {
            chunks.push(chunk);
            total += chunk.byteLength;
        }
        const bytes = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
            bytes.set(chunk, offset);
            offset += chunk.byteLength;
        }
        return bytes;
    }
}

/**
 * Whether `upload` is the stored file: every byte the same, as long as it, and hashing to its digest —
 * decided only once the whole upload has been read, never at the first byte that differs.
 *
 * Compared and not only hashed, because a digest is exactly what this exists not to trust; hashed as
 * well, because that costs nothing on the way past. An upload longer than the row's `size` is refused
 * once it is, so the bound on what is read is the file's own length.
 */
async function sameFile(upload: Readable, stored: Readable, row: Pick<BlobRow, "size" | "sha256">): Promise<boolean> {
    const hash = createHash("sha256");
    const reference = new StoredCursor(stored);
    let received = 0;
    let same = true;
    for await (const chunk of upload as AsyncIterable<Uint8Array>) {
        received += chunk.byteLength;
        if (received > row.size) {
            return false;
        }
        hash.update(chunk);
        // Compared whether or not an earlier chunk already differed: the stored side is read in step
        // with the upload either way, so how long this takes does not depend on where they differ.
        same = (await reference.matches(Buffer.from(chunk))) && same;
    }
    const whole = await reference.exhausted();
    return same && whole && received === row.size && hash.digest("hex") === row.sha256;
}

/** The stored object read forward in step with an upload, one chunk held at a time. */
class StoredCursor {
    private readonly chunks: AsyncIterator<Uint8Array>;
    private held = Buffer.alloc(0);
    private done = false;

    constructor(stream: Readable) {
        this.chunks = (stream as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
    }

    /** Whether the next `bytes.length` stored bytes are `bytes`; consumes them either way. */
    async matches(bytes: Buffer): Promise<boolean> {
        let same = true;
        let offset = 0;
        while (offset < bytes.length) {
            if (!(await this.fill())) {
                // The stored file is shorter than what has arrived.
                return false;
            }
            const step = Math.min(this.held.length, bytes.length - offset);
            same = this.held.subarray(0, step).equals(bytes.subarray(offset, offset + step)) && same;
            this.held = this.held.subarray(step);
            offset += step;
        }
        return same;
    }

    /** Whether the stored file has ended — a file of which the upload is a prefix is not that file. */
    async exhausted(): Promise<boolean> {
        return !(await this.fill());
    }

    /** Makes sure a chunk is held, when there is one left; answers whether there is. */
    private async fill(): Promise<boolean> {
        while (this.held.length === 0 && !this.done) {
            const next = await this.chunks.next();
            if (next.done) {
                this.done = true;
            } else {
                this.held = Buffer.from(next.value);
            }
        }
        return this.held.length > 0;
    }
}

/**
 * What this blob's object weighs in the bucket, which is `size` until compaction has been past.
 *
 * `stored_size` is null on every row that has never been compacted and on every row compaction
 * looked at and left alone, so "null means the same as `size`" is the rule rather than a fallback.
 */
function storedBytes(row: BlobRow): number {
    return row.storedSize ?? row.size;
}
