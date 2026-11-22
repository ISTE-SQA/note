import { open } from "node:fs/promises";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sealedHeaderBytes, sealedSlotBytes } from "./sealed-fs.js";

/**
 * Reading ahead of Postgres, **in parallel**, the blocks its last open read.
 *
 * ### Why this cannot be done the direct way
 *
 * Postgres reads its pages one at a time, through {@link SealedFilesystem}, with synchronous calls:
 * the single backend PGlite runs asks for a page and does nothing until it has it. There is no second
 * backend to ask for another, and the filesystem cannot answer a read it has not been asked for. So
 * an open is a queue of reads, each waiting on the last — and on a laptop that has just booted, each
 * one is a trip to a cold disk, and on Windows a file's first open is also the virus scanner's turn
 * with it.
 *
 * ### What can be done instead
 *
 * An open of the same database asks for nearly the same blocks every time: the control file, the
 * system catalogues, the relation maps — about eighty files and 1.6 MB of a 26,000-row copy's 254 MB,
 * measured. So the open records what it read (`SealedFilesystem.record`), and the next one reads it
 * all first, through `fs/promises`, several files at once, on libuv's thread pool. That happens while
 * PGlite is still compiling its WebAssembly, and while Postgres is reading; the bytes are thrown away,
 * and what is left is the operating system's cache, warm, under every read Postgres is about to make.
 *
 * Nothing here is sealed or unsealed: this reads the stored slots exactly as they sit on disk, and the
 * list is file names and block numbers, which are in the clear already (ADR 0041). A list that is
 * wrong — a file Postgres has since recycled, a block beyond its end — costs a read that finds nothing.
 */

/** Relative path → the block indexes the last open read in it. */
export type WarmList = Record<string, number[]>;

/** More would only queue: libuv reads files with four threads unless told otherwise. */
const concurrency = 8;
/** A ceiling, so that a list written by an open that replayed a large log does not become a scan. */
const maxBytes = 64 * 1024 * 1024;
/** One read is at most this; ranges longer than it are read in pieces. */
const chunkBytes = 1024 * 1024;

export interface Warming {
    /** Stops starting new reads. Reads already in flight finish on their own and are ignored. */
    stop(): void;
    /** What it did, for the open's log line. */
    summary(): { files: number; bytes: number; ms: number; done: boolean };
}

/** The warm list written at the last launch, or undefined when there is none that can be read. */
export function readWarmList(file: string): WarmList | undefined {
    try {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as WarmList) : undefined;
    } catch {
        // None yet — a first open — or one a crash cut short. The open is only slower, never wrong.
        return undefined;
    }
}

/** Writes the warm list for the next launch, renamed into place. */
export function writeWarmList(file: string, list: WarmList): void {
    try {
        // Renamed into place, so that a crash mid-write leaves the old list and not half of one.
        writeFileSync(`${file}.tmp`, JSON.stringify(list), { mode: 0o600 });
        renameSync(`${file}.tmp`, file);
    } catch {
        // A list that cannot be kept is a warm-up that does not happen. Nothing depends on it.
    }
}

/** Where on disk a file's blocks are, as `[offset, length]`, contiguous runs merged, header included. */
export function rangesOf(blocks: readonly number[]): Array<[number, number]> {
    const ranges: Array<[number, number]> = [];
    const sorted = [...new Set(blocks)].filter((index) => Number.isInteger(index) && index >= 0).sort((a, b) => a - b);
    // The header is read on every open of the file, before any block.
    let start = 0;
    let end = sealedHeaderBytes;
    for (const index of sorted) {
        const from = sealedHeaderBytes + index * sealedSlotBytes;
        const to = from + sealedSlotBytes;
        if (from <= end) {
            end = Math.max(end, to);
            continue;
        }
        ranges.push([start, end - start]);
        start = from;
        end = to;
    }
    ranges.push([start, end - start]);
    return ranges;
}

/** What one warm-up has done so far, shared by its workers. */
interface WarmState {
    readonly root: string;
    readonly started: number;
    stopped: boolean;
    done: boolean;
    files: number;
    bytes: number;
    budget: number;
    /** The files not yet taken by a worker. */
    readonly queue: Array<[string, number[]]>;
}

/** Reads one file's listed blocks into a scratch buffer and drops them; a file that cannot be read is skipped. */
async function warmFile(state: WarmState, path: string, blocks: number[]): Promise<void> {
    let handle;
    try {
        handle = await open(join(state.root, path), "r");
    } catch {
        return;
    }
    try {
        state.files += 1;
        const scratch = Buffer.allocUnsafe(chunkBytes);
        for (const [offset, length] of rangesOf(blocks)) {
            for (let at = 0; at < length && !state.stopped && state.budget > 0; at += chunkBytes) {
                const size = Math.min(chunkBytes, length - at, state.budget);
                const { bytesRead } = await handle.read(scratch, 0, size, offset + at);
                state.bytes += bytesRead;
                state.budget -= size;
                if (bytesRead < size) {
                    break;
                }
            }
        }
    } catch {
        // A file Postgres removed or truncated since the list was written.
    } finally {
        // best-effort: a read-only handle loses nothing in a close that fails.
        await handle.close().catch(() => undefined);
    }
}

/** Takes files off the queue one at a time until it is empty, the warm-up is stopped or the budget is spent. */
async function warmWorker(state: WarmState): Promise<void> {
    while (!state.stopped && state.budget > 0) {
        const next = state.queue.shift();
        if (!next) {
            return;
        }
        await warmFile(state, next[0], next[1]);
    }
}

/**
 * Reads the listed files ahead of need, so the open under way finds them in the page cache while
 * PGlite compiles. The list is the one the previous open recorded; {@link writeWarmList} writes the
 * next one.
 */
export function warm(root: string, list: WarmList | undefined): Warming {
    const state: WarmState = {
        root,
        started: Date.now(),
        stopped: false,
        done: false,
        files: 0,
        bytes: 0,
        budget: maxBytes,
        queue: Object.entries(list ?? {})
    };
    void Promise.all(Array.from({ length: concurrency }, () => warmWorker(state))).then(() => {
        state.done = true;
    });

    return {
        stop: () => {
            state.stopped = true;
        },
        summary: () => ({ files: state.files, bytes: state.bytes, ms: Date.now() - state.started, done: state.done })
    };
}
