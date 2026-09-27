import { Transform } from "node:stream";
import { promisify } from "node:util";
import {
    constants,
    createZstdCompress,
    createZstdDecompress,
    zstdCompress,
    zstdCompressSync,
    zstdDecompressSync,
    type ZstdOptions
} from "node:zlib";

/**
 * Storing bytes smaller than they arrived, on the server and in the desktop app's local copy.
 *
 * Object storage is the largest thing a deployment provisions — `infra/tofu/variables.tf` asks for
 * 50Gi of it against 20Gi of Postgres — and the desktop copy is bounded by a limit the user sets, so
 * a byte saved here is a file that fits rather than one that evicts something else. Both sides share
 * this module because a rule about *what is worth compressing* that the two halves disagree about is
 * a rule that will drift: the server would store a compressed PDF and the copy an uncompressed one,
 * and the only symptom would be a storage page whose numbers do not add up.
 *
 * ### The rule
 *
 * **A denylist, not an allowlist.** Compression is attempted on everything except types that are
 * already compressed by definition — a PNG, an MP4, a zip and every zip in a costume (`.docx`,
 * `.odt`, `.epub`, `.jar`, `.apk`). Everything else is tried, and the result is **kept only if it is
 * at least {@link minimumGain} smaller**. That way the question "does this file compress?" is
 * answered by compressing it rather than by guessing from its name, which matters most for exactly
 * the type where guessing fails: a PDF from LaTeX measured 50% smaller and a scanned one 0%, and
 * they share a content type.
 *
 * The denylist is therefore only an optimisation — it saves the CPU of finding out what is already
 * known. Missing an entry costs a compression that is thrown away; a wrong entry costs storage,
 * silently, which is why the list holds only formats whose *container* is compressed and not formats
 * that merely usually are.
 *
 * ### zstd, at level 3
 *
 * Measured over this repository's own source at 64 MiB: zstd-3 saves 74.5% at 165 MiB/s compressing
 * and 181 MiB/s decompressing, against gzip-6's 73.7% at 59 MiB/s and 156 MiB/s. Ratios within a
 * point of each other and roughly three times the speed, so there is no trade to make. Level 9 buys
 * another 4 points at a third of the speed, which is the wrong end for bytes on a path somebody is
 * waiting on.
 *
 * **Which thread pays for it matters as much as how much.** {@link encode} is `zstdCompressSync`, which
 * runs on the calling thread: measured on 2026-09-27, a 64 MiB file held the event loop for 320 ms on
 * an unthrottled core, and a server pod with a fraction of a core stretches that several-fold. So the
 * server — one event loop carrying every request and socket — uses {@link encodeAsync}, which runs the
 * same compression on libuv's threadpool. The streaming forms below are off-thread already.
 *
 * Both runtimes have it: the server is Node ≥ 24 (`engines`), and Electron 44 embeds Node 24.20.
 */

/** How the bytes of a stored object are encoded. `identity` is the file itself, unchanged. */
export type StoredEncoding = "identity" | "zstd";

/**
 * How much smaller the compressed form has to be before it is the one that gets stored.
 *
 * One percent. Deliberately low: the cost of keeping a compressed form that barely wins is one
 * decompression per read, and the cost of refusing it is the bytes for ever. The point of the
 * threshold is not to chase a ratio, it is to refuse the cases where compression *lost* — an
 * already-compressed file that the denylist did not name comes out a few bytes larger, and storing
 * that is worse than doing nothing at all.
 */
export const minimumGain = 0.01;

/**
 * The size below which nothing is attempted.
 *
 * A zstd frame costs nine bytes on incompressible input, and the row, the key and the object's own
 * metadata cost far more than that on either side. Under half a kilobyte the whole question is
 * rounding error, and the measurement bears it out: the seven `text/plain` blobs on the development
 * instance average 23 bytes and compress to 33.
 */
export const minimumBytes = 512;

/** What {@link compressed} costs. See the note on level 3 above. */
const zstdOptions: ZstdOptions = { params: { [constants.ZSTD_c_compressionLevel]: 3 } };

/**
 * Types whose bytes are already compressed, so that trying is only a way of spending CPU.
 *
 * Every entry here is a format whose *container* compresses — not one that usually holds compressed
 * data. `application/x-tar` is absent on purpose: a tar is a concatenation and compresses superbly,
 * which is the whole reason `.tar.gz` exists. So are the legacy Office formats (`.doc`, `.xls`), which
 * are OLE compound files and not compressed at all.
 */
const alreadyCompressed = new Set([
    // Archives and compressed streams.
    "application/zip",
    "application/gzip",
    "application/x-gzip",
    "application/x-bzip2",
    "application/x-bzip",
    "application/x-xz",
    "application/x-lzma",
    "application/x-lz4",
    "application/zstd",
    "application/x-zstd",
    "application/x-compress",
    "application/x-7z-compressed",
    "application/vnd.rar",
    "application/x-rar-compressed",
    "application/java-archive",
    "application/x-apple-diskimage",
    "application/vnd.android.package-archive",
    "application/vnd.debian.binary-package",
    "application/x-deb",
    "application/x-rpm",
    // Raster formats with compression in the format itself. `image/bmp`, `image/x-icon`,
    // `image/tiff` and the netpbm family are absent: all of them are commonly stored raw.
    "image/png",
    "image/apng",
    "image/jpeg",
    "image/pjpeg",
    "image/gif",
    "image/webp",
    "image/avif",
    "image/heic",
    "image/heif",
    "image/jxl",
    "image/jp2",
    "image/jpx",
    "image/jpm",
    // Lossy and lossless codecs alike — all of them entropy-coded. The uncompressed audio formats
    // are deliberately not here: PCM in a `.wav` is one of the most compressible things a person
    // uploads, and `audio/wav` is what it arrives as.
    "audio/mpeg",
    "audio/mp3",
    "audio/mp4",
    "audio/aac",
    "audio/ogg",
    "audio/opus",
    "audio/vorbis",
    "audio/webm",
    "audio/flac",
    "audio/x-flac",
    "audio/x-m4a",
    "audio/amr",
    "audio/3gpp",
    "audio/3gpp2",
    // Web fonts carry their own compression. `font/ttf`, `font/otf` and `application/vnd.ms-fontobject`
    // do not, and are attempted.
    "font/woff",
    "font/woff2",
    "application/font-woff",
    "application/font-woff2"
]);

/**
 * Families where every member is compressed, so listing them individually would only be a list that
 * goes out of date.
 *
 * `video/` is all of them: there is no shipping video codec that stores raw frames. The two office
 * families are zip archives with a manifest, whatever the suffix says.
 */
const alreadyCompressedPrefixes = [
    "video/",
    "application/vnd.openxmlformats-officedocument.",
    "application/vnd.oasis.opendocument."
];

/**
 * Structured-syntax suffixes that name a compressed container (RFC 6839).
 *
 * `application/epub+zip` is the one everybody meets; the rule catches the rest without naming them.
 */
const alreadyCompressedSuffixes = ["+zip", "+gzip"];

/** The type without its parameters, lowercased — `text/html; charset=utf-8` is `text/html`. */
export function essentialType(contentType: string): string {
    return contentType.split(";")[0]!.trim().toLowerCase();
}

/**
 * Whether compressing this type is worth the attempt.
 *
 * False only for the formats above. Everything else answers true and finds out by measuring, which
 * is what {@link encode} does with the answer.
 */
export function worthAttempting(contentType: string): boolean {
    const type = essentialType(contentType);
    if (alreadyCompressed.has(type)) {
        return false;
    }
    return !(
        alreadyCompressedPrefixes.some((prefix) => type.startsWith(prefix)) ||
        alreadyCompressedSuffixes.some((suffix) => type.endsWith(suffix))
    );
}

/** Whether a compressed form of this size is enough smaller than the original to be worth storing. */
export function worthKeeping(plainBytes: number, compressedBytes: number): boolean {
    return compressedBytes <= plainBytes * (1 - minimumGain);
}

/**
 * How to store these bytes: compressed, if that is smaller by enough, and as they are otherwise.
 *
 * The one place the decision is made. Both callers store what comes back and record the `encoding`
 * beside it, so a reader never has to guess and never has to sniff.
 */
export function encode(plain: Buffer, contentType: string): { encoding: StoredEncoding; bytes: Buffer } {
    if (!attempted(plain, contentType)) {
        return { encoding: "identity", bytes: plain };
    }
    let squeezed: Buffer;
    try {
        squeezed = zstdCompressSync(plain, zstdOptions);
    } catch {
        // Nothing about a file makes this throw, but the codec is a native library and the honest
        // fallback is the bytes themselves rather than an upload that fails.
        return { encoding: "identity", bytes: plain };
    }
    return chosen(plain, squeezed);
}

/**
 * {@link encode} on libuv's threadpool rather than the calling thread — the same decision, the same
 * bytes, and an event loop that keeps answering while a large file is compressed.
 */
export async function encodeAsync(
    plain: Buffer,
    contentType: string
): Promise<{ encoding: StoredEncoding; bytes: Buffer }> {
    if (!attempted(plain, contentType)) {
        return { encoding: "identity", bytes: plain };
    }
    let squeezed: Buffer;
    try {
        squeezed = await zstdCompressAsync(plain, zstdOptions);
    } catch {
        // As in `encode`.
        return { encoding: "identity", bytes: plain };
    }
    return chosen(plain, squeezed);
}

const zstdCompressAsync = promisify(zstdCompress);

function attempted(plain: Buffer, contentType: string): boolean {
    return plain.byteLength >= minimumBytes && worthAttempting(contentType);
}

function chosen(plain: Buffer, squeezed: Buffer): { encoding: StoredEncoding; bytes: Buffer } {
    return worthKeeping(plain.byteLength, squeezed.byteLength)
        ? { encoding: "zstd", bytes: squeezed }
        : { encoding: "identity", bytes: plain };
}

/** The bytes back, whatever they were stored as. */
export function decode(stored: Buffer, encoding: StoredEncoding): Buffer {
    return encoding === "zstd" ? zstdDecompressSync(stored) : stored;
}

/** A compressing stream, for a caller that has the bytes as a stream and a place to put the result. */
export function compressStream(): Transform {
    return createZstdCompress(zstdOptions);
}

/** The stream form of {@link decode}, so a large object is never assembled to be sent. */
export function decompressStream(): Transform {
    return createZstdDecompress();
}

/**
 * A stream that passes through only the bytes from `start` to `end` inclusive, counting from the
 * start of what it is given.
 *
 * What makes a byte range answerable over a compressed object without holding the object: the store
 * cannot seek into a zstd frame, but the decompressor produces the plain bytes in order, and a range
 * is a window on those. The prefix before `start` costs CPU to skip and no memory, and once `end` has
 * gone by the source is dropped rather than drained — which for a range at the front of a large file
 * is the difference between decompressing a kilobyte and decompressing all of it.
 */
export function sliceStream(start: number, end: number): Transform {
    let seen = 0;
    return new Transform({
        transform(chunk: Buffer, _encoding, callback) {
            const from = Math.max(0, start - seen);
            const to = Math.min(chunk.byteLength, end - seen + 1);
            seen += chunk.byteLength;
            if (from < to) {
                this.push(chunk.subarray(from, to));
            }
            if (seen > end) {
                this.push(null);
            }
            callback(null);
        }
    });
}

/**
 * A `Range` header, as the two numbers it names, or undefined for anything this cannot answer.
 *
 * Deliberately narrow. `BlobStorage` hands a range straight to the object store and lets it do the
 * interpreting, which is right and is not available here: a compressed object has to be ranged by
 * this process. So this reads the two forms that clients actually send — `bytes=a-b` and `bytes=a-`,
 * plus the suffix form `bytes=-n` — and answers undefined for multipart ranges and for anything
 * malformed, which the caller turns into a plain 200 with the whole body. A server may always ignore
 * a range, and answering the wrong bytes is the one outcome that is worse than ignoring it.
 */
export function parseRange(header: string, size: number): { start: number; end: number } | undefined {
    const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
    if (!match || size <= 0) {
        return undefined;
    }
    const [, first, last] = match;
    if (first === "" && last === "") {
        return undefined;
    }
    // `bytes=-n`: the last n bytes, and a request for more than there are is the whole thing.
    if (first === "") {
        const length = Number(last);
        return length > 0 ? { start: Math.max(0, size - length), end: size - 1 } : undefined;
    }
    const start = Number(first);
    const end = last === "" ? size - 1 : Math.min(Number(last), size - 1);
    if (start > end || start >= size) {
        return undefined;
    }
    return { start, end };
}
