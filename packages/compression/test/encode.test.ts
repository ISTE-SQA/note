import {
    decode,
    decompressStream,
    encode,
    encodeAsync,
    essentialType,
    minimumBytes,
    parseRange,
    sliceStream,
    worthAttempting,
    worthKeeping
} from "@note/compression";
import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { zstdCompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";

/** Text of a realistic shape: repetitive enough to compress, not one byte repeated. */
function prose(bytes: number): Buffer {
    const line = "The quarterly report is attached; please review section four before Thursday.\n";
    return Buffer.from(line.repeat(Math.ceil(bytes / line.length))).subarray(0, bytes);
}

async function collect(stream: Readable | NodeJS.ReadableStream): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
        chunks.push(Buffer.from(chunk as Uint8Array));
    }
    return Buffer.concat(chunks);
}

describe("worthAttempting", () => {
    it("refuses the formats that carry their own compression", () => {
        for (const type of [
            "image/png",
            "image/jpeg",
            "image/webp",
            "image/avif",
            "video/mp4",
            "video/quicktime",
            "audio/mpeg",
            "audio/flac",
            "application/zip",
            "application/gzip",
            "application/x-7z-compressed",
            "application/epub+zip",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            "application/vnd.oasis.opendocument.text",
            "font/woff2"
        ]) {
            expect(worthAttempting(type), type).toBe(false);
        }
    });

    it("attempts everything else, including the ones that look compressed and are not", () => {
        for (const type of [
            "application/pdf",
            "text/plain",
            "text/csv",
            "image/svg+xml",
            "application/json",
            "application/octet-stream",
            // A tar is a concatenation; `.tar.gz` exists precisely because it compresses.
            "application/x-tar",
            // OLE compound files, not zips.
            "application/msword",
            "application/vnd.ms-excel",
            // Commonly stored raw, whatever the format permits.
            "image/bmp",
            "image/x-icon",
            "image/tiff",
            "audio/wav",
            "audio/x-wav",
            "font/ttf",
            "application/wasm"
        ]) {
            expect(worthAttempting(type), type).toBe(true);
        }
    });

    it("ignores content type parameters", () => {
        expect(essentialType("text/html; charset=utf-8")).toBe("text/html");
        expect(worthAttempting("IMAGE/PNG")).toBe(false);
        expect(worthAttempting("image/png; foo=bar")).toBe(false);
    });
});

describe("encode", () => {
    it("compresses text and comes back with the same bytes", () => {
        const plain = prose(64 * 1024);
        const stored = encode(plain, "text/plain");
        expect(stored.encoding).toBe("zstd");
        expect(stored.bytes.byteLength).toBeLessThan(plain.byteLength / 2);
        expect(decode(stored.bytes, stored.encoding).equals(plain)).toBe(true);
    });

    it("leaves incompressible bytes alone rather than storing them larger", () => {
        // Random bytes under a type nothing denylists: the attempt is made and loses, and the plain
        // form is what gets stored. This is the case the threshold exists for.
        const plain = randomBytes(64 * 1024);
        const stored = encode(plain, "application/octet-stream");
        expect(stored.encoding).toBe("identity");
        expect(stored.bytes.byteLength).toBe(plain.byteLength);
    });

    it("does not attempt a denylisted type even when the bytes would compress", () => {
        // Prose mislabelled as a PNG. The bytes compress; the policy does not look at them.
        const stored = encode(prose(64 * 1024), "image/png");
        expect(stored.encoding).toBe("identity");
    });

    it("leaves anything under the floor alone", () => {
        const stored = encode(prose(minimumBytes - 1), "text/plain");
        expect(stored.encoding).toBe("identity");
    });

    it("keeps a form that wins by more than one percent and refuses one that does not", () => {
        expect(worthKeeping(1000, 989)).toBe(true);
        expect(worthKeeping(1000, 990)).toBe(true);
        expect(worthKeeping(1000, 991)).toBe(false);
        expect(worthKeeping(1000, 1009)).toBe(false);
    });

    it("decodes an identity blob without touching it", () => {
        const plain = randomBytes(64);
        expect(decode(plain, "identity")).toBe(plain);
    });
});

describe("encodeAsync", () => {
    it("makes the decision encode makes, and its frame decodes to the same file", async () => {
        // The server uses this form and the desktop the other, and a file the two halves store
        // differently is exactly the drift this module exists to prevent. Not byte for byte: the
        // one-shot call writes the content size into the frame header and the threadpool one does
        // not, so the frames differ by a few header bytes and decode identically.
        for (const [plain, type] of [
            [prose(64 * 1024), "text/plain"],
            [randomBytes(64 * 1024), "application/octet-stream"],
            [prose(64 * 1024), "image/png"],
            [prose(minimumBytes - 1), "text/plain"]
        ] as const) {
            const sync = encode(plain, type);
            const off = await encodeAsync(plain, type);
            expect(off.encoding, type).toBe(sync.encoding);
            expect(decode(off.bytes, off.encoding).equals(plain), type).toBe(true);
        }
    });
});

describe("parseRange", () => {
    it("reads the two forms clients send", () => {
        expect(parseRange("bytes=0-99", 1000)).toEqual({ start: 0, end: 99 });
        expect(parseRange("bytes=500-", 1000)).toEqual({ start: 500, end: 999 });
        expect(parseRange("bytes=-100", 1000)).toEqual({ start: 900, end: 999 });
        expect(parseRange(" bytes=10-20 ", 1000)).toEqual({ start: 10, end: 20 });
    });

    it("clamps an end past the last byte", () => {
        expect(parseRange("bytes=900-5000", 1000)).toEqual({ start: 900, end: 999 });
        expect(parseRange("bytes=-5000", 1000)).toEqual({ start: 0, end: 999 });
    });

    it("answers undefined for anything it should not try to interpret", () => {
        // A multipart range, a reversed one, one past the end, and nonsense. Each becomes a plain
        // 200 with the whole body rather than a guess at what was meant.
        expect(parseRange("bytes=0-99,200-299", 1000)).toBeUndefined();
        expect(parseRange("bytes=500-100", 1000)).toBeUndefined();
        expect(parseRange("bytes=1000-", 1000)).toBeUndefined();
        expect(parseRange("bytes=-", 1000)).toBeUndefined();
        expect(parseRange("items=0-99", 1000)).toBeUndefined();
        expect(parseRange("bytes=0-99", 0)).toBeUndefined();
    });
});

describe("sliceStream", () => {
    it("answers a range out of a compressed object without holding the object", async () => {
        const plain = prose(256 * 1024);
        const stored = zstdCompressSync(plain);
        for (const [start, end] of [
            [0, 0],
            [0, 1023],
            [1000, 2000],
            [plain.byteLength - 10, plain.byteLength - 1],
            [0, plain.byteLength - 1]
        ]) {
            const out = await collect(Readable.from([stored]).pipe(decompressStream()).pipe(sliceStream(start!, end!)));
            expect(out.equals(plain.subarray(start, end! + 1)), `${start}-${end}`).toBe(true);
        }
    });

    it("stops reading once the range has gone by", async () => {
        // The point of slicing in the stream rather than after it: a range at the front of a large
        // file must not decompress the whole of it.
        const plain = prose(4 * 1024 * 1024);
        const stored = zstdCompressSync(plain);
        const source = Readable.from([stored]);
        const out = await collect(source.pipe(decompressStream()).pipe(sliceStream(0, 99)));
        expect(out.equals(plain.subarray(0, 100))).toBe(true);
    });

    it("round-trips through a pipeline", async () => {
        const plain = prose(8192);
        const chunks: Buffer[] = [];
        await pipeline(Readable.from([zstdCompressSync(plain)]), decompressStream(), async (source) => {
            for await (const chunk of source) {
                chunks.push(Buffer.from(chunk as Uint8Array));
            }
        });
        expect(Buffer.concat(chunks).equals(plain)).toBe(true);
    });
});
