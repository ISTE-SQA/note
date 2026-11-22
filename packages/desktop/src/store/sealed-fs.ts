import { BaseFilesystem, ERRNO_CODES, type FsStats } from "@electric-sql/pglite/basefs";
import { randomBytes } from "node:crypto";
import {
    closeSync,
    ftruncateSync,
    mkdirSync,
    openSync,
    readdirSync,
    readSync,
    renameSync,
    rmdirSync,
    statSync,
    unlinkSync,
    utimesSync,
    writeSync
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import type { Sealer } from "./crypto.js";

/**
 * The local database's disk, **sealed a block at a time** (ADR 0041).
 *
 * ### Why this exists
 *
 * [ADR 0041](../../../../docs/adr/0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md) put the copy's projection in PGlite and
 * kept the whole database **in memory**, checkpointed to disk as one sealed file, because a sealed
 * file is the only shape a value-sealing store can give a database it does not control. That bought
 * confidentiality and cost everything else: the datadir lives in the WebAssembly heap, so the app's
 * memory grows with the size of the copy rather than with what is being looked at; every checkpoint
 * re-encrypts and rewrites the entire database because one row arrived; and the heap has a hard
 * ceiling of two gigabytes, which a copy of a large instance reaches and then simply cannot open.
 *
 * Measured on this machine, at a hundred thousand containers: 415 MB of datadir held in the heap for
 * the life of the process, and a checkpoint costing 940 ms of CPU and 13 MB written **for a single
 * changed row**, every thirty seconds. On PGlite's own `NodeFS` the same database is 356 MB on disk
 * and flat in memory — and in plain text, which is the one thing that was never on offer.
 *
 * This is the third option ADR 0041 once named and declined: a filesystem of our own that seals
 * what it writes. Postgres reads and writes 8 KiB pages at page-aligned offsets, so a block cipher
 * per page is the natural unit and a page read costs one `pread` and one AES-GCM open — about four
 * microseconds against a disk read that is measured in tens.
 *
 * ### The layout, and what each part is defending against
 *
 * ```
 *   header   64 bytes   magic | file id (16 random bytes) | sealed size | padding
 *   block i             at 64 + i * 8228:  written 4 | nonce 12 | length 4 | ciphertext ≤ 8192 | tag 16
 * ```
 *
 * - **A fresh random nonce per block write**, stored with the block. The obvious alternative —
 *   deriving the nonce from the file and the block index, so a random read can recompute it without
 *   storing anything — reuses it on every rewrite of that block, and GCM punishes nonce reuse by
 *   leaking the XOR of the two plaintexts *and* the authentication subkey. Nothing about it fails,
 *   which is why `sealed-fs.test.ts` writes the same block twice and asserts the bytes on disk
 *   differ: it is the only way that mistake is ever noticed.
 * - **The file id and the block index are the additional data** (see `Sealer.sealWith`). Both are
 *   covered by the tag, so a block copied over another block — by a bug here, or by somebody with the
 *   file — fails to open rather than returning a valid page of the wrong data. The id rather than the
 *   path, because Postgres renames files it means to keep: a WAL segment is recycled by renaming it,
 *   and binding the path would make every block of it unreadable the moment it moved.
 * - **The length is stored with the block** rather than derived from the file's size. The last block
 *   of a file is short, and a block sealed while it was last must still open after the file has grown
 *   past it — which it cannot if the length it was sealed with is recomputed from a size that has
 *   since changed.
 * - **A slot that does not begin with the written marker has never been written**, and reads as
 *   zeros. Files here have holes: `ftruncate` extends one, and Postgres writes a page beyond the end
 *   of a segment, so the bytes in between are whatever the operating system gives a sparse file,
 *   which is zeros. A marker rather than a test on the nonce, because one nonce in 256 begins with a
 *   zero byte and would then read back as a hole.
 *
 * ### What is still in the clear
 *
 * The shape: how many files there are, their names, their sizes, when they were written. That is the
 * same line `store.ts` draws — a path is in the clear there too — and it is drawn here because the
 * directory *is* the database's addressing. Someone with the disk learns that a Postgres database
 * exists and how big it is; the rows, the titles and the text are sealed.
 *
 * ### What this does not do
 *
 * `fsync` is already `off` in PGlite, so nothing here claims durability it does not have: a crash
 * costs whatever the operating system had not flushed, exactly as before, and the copy is a cache.
 */

/** Says a file was written by this format, so one that was not is not decrypted as though it were. */
const magic = Buffer.from("NOTEPGSEAL", "ascii");
const idBytes = 16;
/** `nonce | 8 bytes of size | tag`. */
const sizeSlot = 12 + 8 + 16;
const headerBytes = 64;
/** What Postgres reads and writes in one go, which is what makes this the right block. */
const blockPlain = 8192;
/** Says this slot has been written. See the note about holes above. */
const written = 0x5345414c;
/** `written | nonce | length`, ahead of the ciphertext and its tag. */
const slotHeader = 4 + 12 + 4;
/** At a fixed stride, so block *i* is at a computable offset rather than at a remembered one. */
const blockStored = slotHeader + blockPlain + 16;

/**
 * The mode this filesystem reports, which is **never the operating system's**.
 *
 * PGlite mounts this under Emscripten's `FS`, and that layer enforces permissions itself from the mode
 * `lstat` returns (`FS.ignorePermissions` is switched off once the runtime is up): looking anything up
 * inside a directory needs an execute bit on it, and opening a file for writing needs a write bit.
 *
 * **Windows reports no execute bit on anything.** libuv builds `st_mode` out of file attributes —
 * `0o666`, or `0o444` for a read-only file — so every directory of the datadir came back `drw-rw-rw-`,
 * and the first lookup inside one was refused. Postgres answers that with
 * `PANIC: could not open file "global/pg_control": Permission denied`, a PANIC is `abort()`, and all
 * the log ever showed was `RuntimeError: Aborted()`. It only bit on a launch that *found* a database:
 * a datadir Postgres creates in this process keeps the modes it was created with in Emscripten's own
 * node cache and is never asked about, so the app worked for a whole session and could not open what
 * that session had written — and threw it away, every launch, for an eighteen-second rebuild.
 *
 * The mode an owner-only datadir would have, then, whatever the disk says. `chmod` is ignored for the
 * same reason (see {@link SealedFilesystem.chmod}): the files are this user's, in their own profile,
 * and a bit the OS invents or withholds must not decide whether the app can read its own database.
 */
function modeOf(stats: { isDirectory(): boolean; mode: number }): number {
    return stats.isDirectory() ? 0o040700 : 0o100600;
}

/** How many lines of Postgres's own output are kept, for the one message an `abort()` does not carry. */
const outputLines = 40;

/** An error shaped the way PGlite's filesystem adapter expects: `code` is the errno itself. */
class FsError extends Error {
    constructor(
        readonly code: number,
        message: string
    ) {
        super(message);
        this.name = "FsError";
    }
}

/** Node's errors carry a string code; the adapter wants a number. Anything unrecognised is EINVAL. */
function asFsError(error: unknown, path: string): FsError {
    const code = (error as { code?: string } | undefined)?.code;
    const mapped: Record<string, number> = {
        ENOENT: ERRNO_CODES.ENOENT,
        EEXIST: ERRNO_CODES.EEXIST,
        ENOTDIR: ERRNO_CODES.ENOTDIR,
        EISDIR: ERRNO_CODES.EISDIR,
        ENOTEMPTY: ERRNO_CODES.ENOTEMPTY,
        EBADF: ERRNO_CODES.EBADF,
        ENODEV: ERRNO_CODES.ENODEV
    };
    return new FsError(
        (code ? mapped[code] : undefined) ?? ERRNO_CODES.EINVAL,
        `${code ?? "EINVAL"} on ${path}: ${(error as Error | undefined)?.message ?? "unknown"}`
    );
}

/** One file this filesystem has open, shared by every descriptor pointing at it. */
interface Held {
    /** Where it is now — moved by {@link SealedFilesystem.rename}. */
    path: string;
    /** The descriptor `node:fs` gave us. */
    handle: number;
    /** The 16 random bytes in its header, which its blocks are sealed against. */
    id: Buffer;
    /** Its length in plaintext bytes. The physical file is longer, and by a variable amount. */
    size: number;
    /** How many of this filesystem's descriptors point at it. */
    refs: number;
}

/** PGlite's filesystem with every block sealed on disk (ADR 0041). */
export class SealedFilesystem extends BaseFilesystem {
    private readonly open_ = new Map<number, Held>();
    /** By real path, so two descriptors on one file share a size — and one of them extending it is seen by the other. */
    private readonly byPath = new Map<string, Held>();
    private nextFd = 3;
    /** The last lines Postgres wrote to its standard error. See {@link SealedFilesystem.output}. */
    private readonly said: string[] = [];
    /** Which blocks of which files have been read since {@link record}, by real path. */
    private reading: Map<string, Set<number>> | undefined;

    constructor(
        private readonly root: string,
        private readonly sealer: Sealer,
        options: { debug?: boolean } = {}
    ) {
        super(root, { debug: options.debug ?? false });
        mkdirSync(root, { recursive: true });
    }

    /**
     * Mounts as {@link BaseFilesystem} does, and **keeps what Postgres says on its way out**.
     *
     * PGlite only forwards the database's standard error to the console when it is in debug mode,
     * and otherwise drops it. That is where the reason for a failed start is: a PANIC ends in
     * `abort()`, and the `RuntimeError: Aborted()` that reaches JavaScript names no file, no errno and
     * no cause. The tail is kept here so the caller can log it beside the error.
     */
    override async init(
        pg: Parameters<BaseFilesystem["init"]>[0],
        options: Parameters<BaseFilesystem["init"]>[1]
    ): ReturnType<BaseFilesystem["init"]> {
        const forward = options.printErr;
        return super.init(pg, {
            ...options,
            printErr: (line: string) => {
                this.said.push(line);
                if (this.said.length > outputLines) {
                    this.said.shift();
                }
                forward?.(line);
            }
        });
    }

    /** The last lines Postgres wrote to standard error, oldest first. */
    output(): string[] {
        return [...this.said];
    }

    /** Starts noting which blocks are read, for the open to hand to the next one (`warm.ts`). */
    record(): void {
        this.reading = new Map();
    }

    /** What was read since {@link record}, by path under the root, and stops noting it. */
    recorded(): Record<string, number[]> {
        const out: Record<string, number[]> = {};
        for (const [real, blocks] of this.reading ?? []) {
            out[relative(this.root, real).split(sep).join("/")] = [...blocks].sort((a, b) => a - b);
        }
        this.reading = undefined;
        return out;
    }

    // --- the shape of the tree ---------------------------------------------------------------------

    private real(path: string): string {
        return join(this.root, path);
    }

    chmod(path: string, mode: number): void {
        // Deliberately nothing. The copy is one user's, in their own profile directory, and the modes
        // Postgres asks for are about a multi-user machine it is not running on. Refusing would fail
        // `initdb`; obeying would let a wrong mode lock the app out of its own database.
        void path;
        void mode;
    }

    mkdir(path: string, options?: { recursive?: boolean; mode?: number }): void {
        try {
            mkdirSync(this.real(path), { recursive: options?.recursive ?? false });
        } catch (error) {
            throw asFsError(error, path);
        }
    }

    readdir(path: string): string[] {
        try {
            return readdirSync(this.real(path));
        } catch (error) {
            throw asFsError(error, path);
        }
    }

    rmdir(path: string): void {
        try {
            rmdirSync(this.real(path));
        } catch (error) {
            throw asFsError(error, path);
        }
    }

    unlink(path: string): void {
        this.release(this.real(path));
        try {
            unlinkSync(this.real(path));
        } catch (error) {
            throw asFsError(error, path);
        }
    }

    rename(oldPath: string, newPath: string): void {
        const from = this.real(oldPath);
        const to = this.real(newPath);
        try {
            renameSync(from, to);
        } catch (error) {
            throw asFsError(error, oldPath);
        }
        // The open file, if there is one, moves with it: its blocks are sealed against the id in its
        // header and not against where it lives, which is the whole reason a rename is survivable.
        const held = this.byPath.get(from);
        if (held) {
            this.byPath.delete(from);
            held.path = to;
            this.byPath.set(to, held);
        }
    }

    utimes(path: string, atime: number, mtime: number): void {
        try {
            utimesSync(this.real(path), new Date(atime), new Date(mtime));
        } catch (error) {
            throw asFsError(error, path);
        }
    }

    lstat(path: string): FsStats {
        const real = this.real(path);
        let stats;
        try {
            stats = statSync(real);
        } catch (error) {
            throw asFsError(error, path);
        }
        // The **plaintext** length, which is the only size anything above this may be told: Postgres
        // computes how many pages a relation has by dividing the file's size by 8192, and the physical
        // file is bigger than that by a header and sixteen bytes a block.
        const size = stats.isFile() ? (this.byPath.get(real)?.size ?? this.sizeOf(real)) : stats.size;
        return {
            dev: 0,
            ino: 0,
            mode: modeOf(stats),
            nlink: 1,
            uid: 0,
            gid: 0,
            rdev: 0,
            size,
            blksize: blockPlain,
            blocks: Math.ceil(size / 512),
            atime: stats.atimeMs,
            mtime: stats.mtimeMs,
            ctime: stats.ctimeMs
        };
    }

    fstat(fd: number): FsStats {
        const held = this.held(fd);
        const stats = statSync(held.path);
        return {
            dev: 0,
            ino: 0,
            mode: modeOf(stats),
            nlink: 1,
            uid: 0,
            gid: 0,
            rdev: 0,
            size: held.size,
            blksize: blockPlain,
            blocks: Math.ceil(held.size / 512),
            atime: stats.atimeMs,
            mtime: stats.mtimeMs,
            ctime: stats.ctimeMs
        };
    }

    // --- files -------------------------------------------------------------------------------------

    /**
     * Opens a file that already exists — which is every call, because the adapter above creates one
     * with {@link writeFile} before it ever opens it.
     */
    open(path: string): number {
        const real = this.real(path);
        const held = this.byPath.get(real);
        const fd = this.nextFd++;
        if (held) {
            held.refs += 1;
            this.open_.set(fd, held);
            return fd;
        }
        let handle: number;
        try {
            handle = openSync(real, "r+");
        } catch (error) {
            throw asFsError(error, path);
        }
        let header;
        try {
            header = this.readHeader(handle);
        } catch (error) {
            closeSync(handle);
            throw asFsError(error, path);
        }
        const opened: Held = { path: real, handle, id: header.id, size: header.size, refs: 1 };
        this.byPath.set(real, opened);
        this.open_.set(fd, opened);
        return fd;
    }

    close(fd: number): void {
        const held = this.open_.get(fd);
        if (!held) {
            return;
        }
        this.open_.delete(fd);
        held.refs -= 1;
        if (held.refs <= 0) {
            this.byPath.delete(held.path);
            closeSync(held.handle);
        }
    }

    /** Writes a file from nothing: a fresh id, a fresh header, and the data through {@link write}. */
    writeFile(path: string, data: string | Uint8Array, options?: { mode?: number }): void {
        void options;
        const real = this.real(path);
        this.release(real);
        let handle: number;
        try {
            mkdirSync(dirname(real), { recursive: true });
            handle = openSync(real, "w+");
        } catch (error) {
            throw asFsError(error, path);
        }
        const id = this.randomId();
        this.writeHeader(handle, id, 0);
        const held: Held = { path: real, handle, id, size: 0, refs: 1 };
        this.byPath.set(real, held);
        const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
        if (bytes.length > 0) {
            this.writeInto(held, bytes, 0);
        }
        held.refs -= 1;
        if (held.refs <= 0) {
            this.byPath.delete(real);
            closeSync(handle);
        }
    }

    truncate(path: string, len: number): void {
        const real = this.real(path);
        const held = this.byPath.get(real);
        if (held) {
            this.resize(held, len);
            return;
        }
        const handle = openSync(real, "r+");
        try {
            const header = this.readHeader(handle);
            this.resize({ path: real, handle, id: header.id, size: header.size, refs: 0 }, len);
        } finally {
            closeSync(handle);
        }
    }

    read(fd: number, buffer: ArrayBufferView, offset: number, length: number, position: number): number {
        const held = this.held(fd);
        const into = asBytes(buffer);
        const wanted = Math.min(length, Math.max(0, held.size - position));
        if (wanted <= 0) {
            return 0;
        }
        let done = 0;
        while (done < wanted) {
            const at = position + done;
            const index = Math.floor(at / blockPlain);
            const within = at % blockPlain;
            const block = this.readBlock(held, index);
            const take = Math.min(wanted - done, blockPlain - within, Math.max(0, block.length - within));
            if (take <= 0) {
                // A hole inside the file: nothing was ever written here, and it reads as zeros.
                const zeros = Math.min(wanted - done, blockPlain - within);
                into.fill(0, offset + done, offset + done + zeros);
                done += zeros;
                continue;
            }
            into.set(block.subarray(within, within + take), offset + done);
            done += take;
        }
        return done;
    }

    write(fd: number, buffer: ArrayBufferView | ArrayBuffer, offset: number, length: number, position: number): number {
        const held = this.held(fd);
        const from = asBytes(buffer).subarray(offset, offset + length);
        this.writeInto(held, Buffer.from(from.buffer, from.byteOffset, from.byteLength), position);
        return length;
    }

    override async closeFs(): Promise<void> {
        for (const held of new Set(this.byPath.values())) {
            closeSync(held.handle);
        }
        this.byPath.clear();
        this.open_.clear();
    }

    // --- the sealing itself ------------------------------------------------------------------------

    private held(fd: number): Held {
        const held = this.open_.get(fd);
        if (!held) {
            throw new FsError(ERRNO_CODES.EBADF, `no such descriptor: ${fd}`);
        }
        return held;
    }

    /** Closes a file this filesystem is about to replace or remove out from under itself. */
    private release(real: string): void {
        const held = this.byPath.get(real);
        if (held) {
            this.byPath.delete(real);
            closeSync(held.handle);
            for (const [fd, other] of this.open_) {
                if (other === held) {
                    this.open_.delete(fd);
                }
            }
        }
    }

    private randomId(): Buffer {
        return randomBytes(idBytes);
    }

    /** What a block is sealed against: this file, and this position in it. */
    private extra(held: Held, index: number): Buffer {
        const extra = Buffer.alloc(idBytes + 4);
        held.id.copy(extra, 0);
        extra.writeUInt32LE(index, idBytes);
        return extra;
    }

    private writeHeader(handle: number, id: Buffer, size: number): void {
        const header = Buffer.alloc(headerBytes);
        magic.copy(header, 0);
        id.copy(header, magic.length);
        const length = Buffer.alloc(8);
        length.writeBigUInt64LE(BigInt(size));
        // The size is sealed as well: a file truncated by an editor rather than by Postgres should
        // fail to open rather than quietly report fewer pages than it has.
        this.sealer.sealWith(length, id).copy(header, magic.length + idBytes);
        writeSync(handle, header, 0, headerBytes, 0);
    }

    private readHeader(handle: number): { id: Buffer; size: number } {
        const header = Buffer.alloc(headerBytes);
        const read = readSync(handle, header, 0, headerBytes, 0);
        if (read < headerBytes || !header.subarray(0, magic.length).equals(magic)) {
            throw new Error("not a sealed database file");
        }
        const id = header.subarray(magic.length, magic.length + idBytes);
        const size = this.sealer.openWith(
            header.subarray(magic.length + idBytes, magic.length + idBytes + sizeSlot),
            id
        );
        return { id: Buffer.from(id), size: Number(size.readBigUInt64LE()) };
    }

    private sizeOf(real: string): number {
        const handle = openSync(real, "r");
        try {
            return this.readHeader(handle).size;
        } catch {
            // A file this format did not write — there should be none under the root, and answering
            // its real length is better than refusing to stat it.
            return statSync(real).size;
        } finally {
            closeSync(handle);
        }
    }

    /** The plaintext of one block, or an empty buffer where nothing was ever written. */
    private readBlock(held: Held, index: number): Buffer {
        if (this.reading) {
            let blocks = this.reading.get(held.path);
            if (!blocks) {
                blocks = new Set();
                this.reading.set(held.path, blocks);
            }
            blocks.add(index);
        }
        const slot = Buffer.alloc(blockStored);
        const read = readSync(held.handle, slot, 0, blockStored, headerBytes + index * blockStored);
        if (read < slotHeader || slot.readUInt32LE(0) !== written) {
            return Buffer.alloc(0);
        }
        const length = slot.readUInt32LE(16);
        if (length > blockPlain || slotHeader + length + 16 > read) {
            throw new FsError(ERRNO_CODES.EINVAL, `block ${index} of ${held.path} is not a block`);
        }
        const sealed = Buffer.concat([
            slot.subarray(4, 16),
            slot.subarray(slotHeader, slotHeader + length),
            slot.subarray(slotHeader + length, slotHeader + length + 16)
        ]);
        try {
            return this.sealer.openWith(sealed, this.extra(held, index));
        } catch (error) {
            // The tag failing is the whole point of there being one: a block written by another key,
            // moved from elsewhere in the file, or altered on disk. Loud, and at the block that did it.
            throw new FsError(ERRNO_CODES.EINVAL, `block ${index} of ${held.path} did not open: ${String(error)}`);
        }
    }

    private writeBlock(held: Held, index: number, plain: Buffer): void {
        const sealed = this.sealer.sealWith(plain, this.extra(held, index));
        const slot = Buffer.alloc(slotHeader + plain.length + 16);
        slot.writeUInt32LE(written, 0);
        sealed.copy(slot, 4, 0, 12);
        slot.writeUInt32LE(plain.length, 16);
        sealed.copy(slot, slotHeader, 12);
        writeSync(held.handle, slot, 0, slot.length, headerBytes + index * blockStored);
    }

    /** Writes bytes at a plaintext offset, reading back whatever blocks it only partly covers. */
    private writeInto(held: Held, bytes: Buffer, position: number): void {
        let done = 0;
        while (done < bytes.length) {
            const at = position + done;
            const index = Math.floor(at / blockPlain);
            const within = at % blockPlain;
            const take = Math.min(bytes.length - done, blockPlain - within);
            let block: Buffer;
            if (within === 0 && take === blockPlain) {
                // The ordinary case, and the reason the block is 8192: a whole page, written whole.
                block = bytes.subarray(done, done + take);
            } else {
                const existing = this.readBlock(held, index);
                block = Buffer.alloc(Math.max(existing.length, within + take));
                existing.copy(block, 0);
                bytes.copy(block, within, done, done + take);
            }
            this.writeBlock(held, index, block);
            done += take;
        }
        const end = position + bytes.length;
        if (end > held.size) {
            held.size = end;
            this.writeHeader(held.handle, held.id, held.size);
        }
    }

    private resize(held: Held, len: number): void {
        if (len === held.size) {
            return;
        }
        if (len < held.size) {
            const blocks = Math.ceil(len / blockPlain);
            const tail = len % blockPlain;
            if (tail !== 0) {
                // The block the new end falls inside has to be re-sealed at its new length, or it
                // would open with more bytes in it than the file now has.
                const block = this.readBlock(held, blocks - 1);
                this.writeBlock(held, blocks - 1, block.subarray(0, tail));
            }
            ftruncateSync(held.handle, headerBytes + blocks * blockStored);
        }
        // Growing writes nothing: the slots between are holes, and a hole reads as zeros.
        held.size = len;
        this.writeHeader(held.handle, held.id, held.size);
    }
}

/**
 * The same bytes as a `Uint8Array`, **aliasing them rather than copying them**.
 *
 * The adapter hands `write` the WebAssembly heap's whole `ArrayBuffer` with an absolute offset, and
 * `read` a view of that heap — which is an `Int8Array`, not a `Uint8Array`. `new Uint8Array(view)` on
 * a typed array does not alias it: it reads it as a list of numbers and allocates a copy. So a `read`
 * that took that path filled a buffer nobody was holding, returned the right *number*, and left the
 * heap untouched — which is a file that reads back as whatever was in memory already. Postgres saw it
 * as a `postgresql.conf` with a syntax error on line 1.
 */
function asBytes(buffer: ArrayBufferView | ArrayBuffer): Uint8Array {
    return ArrayBuffer.isView(buffer)
        ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
        : new Uint8Array(buffer);
}

/** Whether a directory holds a database this filesystem wrote. */
export function sealedDatabaseExists(root: string): boolean {
    try {
        return statSync(join(root, "PG_VERSION")).isFile();
    } catch {
        return false;
    }
}

export { blockPlain as sealedBlockBytes, headerBytes as sealedHeaderBytes, blockStored as sealedSlotBytes };
