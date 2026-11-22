import type { StoredEncoding } from "@note/compression";
import { Worker } from "node:worker_threads";
import type { Sealer } from "./crypto.js";
import type { Logger } from "../logger.js";

/**
 * A row's bytes, turned into what is stored and back, **on a thread that is not the main process**.
 *
 * The main process is every window's thread: it serves the shell over the loopback origin, answers
 * IPC, runs the sync socket and — in Electron — is the browser's own UI thread. A large row costs it
 * the most of anything the store does, and all of it is plain computation over bytes. Measured on
 * 2026-09-27 for 64 MiB of text: compressing 320–540 ms, sealing about 300, opening about 400,
 * decompressing about 260. A file somebody opens offline was the last two in a row, and a file the
 * copy received was the first two, with the window frozen for each.
 *
 * Small rows stay where they are — see `offThreadBytes` in `store.ts`. A message to a thread and back
 * costs a fraction of a millisecond and a copy of the bytes each way, which is more than a sealed
 * JSON listing costs to do in place.
 */

export type CodecCall =
    | { id: number; op: "pack"; body: Uint8Array; contentType: string; encoding?: StoredEncoding }
    | { id: number; op: "unpack"; sealed: Uint8Array; encoding: StoredEncoding };

export type CodecReply =
    | { id: number; encoding?: StoredEncoding; bytes: Uint8Array }
    | { id: number; error: string; bytes?: undefined };

/** A row's bytes compressed and sealed, or opened and decompressed, on a worker thread. See above. */
export class RowCodec {
    private worker: Worker | undefined;
    private readonly pending = new Map<number, { resolve(reply: CodecReply): void; reject(error: Error): void }>();
    private next = 1;

    constructor(
        private readonly sealer: Sealer,
        private readonly log: Logger
    ) {}

    /**
     * The sealed form of `body`: compressed first if `@note/compression` says so, unless `encoding`
     * says the bytes already are what is to be stored — a zstd frame the server sent as it holds it.
     */
    async pack(
        body: Buffer,
        contentType: string,
        encoding?: StoredEncoding
    ): Promise<{ encoding: StoredEncoding; sealed: Buffer }> {
        const reply = await this.call({ op: "pack", body, contentType, ...(encoding && { encoding }) });
        return { encoding: reply.encoding ?? "identity", sealed: asBuffer(reply.bytes) };
    }

    /** The plain body back out of a stored row. */
    async unpack(sealed: Buffer, encoding: StoredEncoding): Promise<Buffer> {
        const reply = await this.call({ op: "unpack", sealed, encoding });
        return asBuffer(reply.bytes);
    }

    close(): void {
        const worker = this.worker;
        this.worker = undefined;
        this.fail(new Error("The local copy's codec was closed"));
        void worker?.terminate();
    }

    private call(call: DistributiveOmit<CodecCall, "id">): Promise<CodecReply & { bytes: Uint8Array }> {
        const id = this.next++;
        const worker = this.started();
        return new Promise((resolve, reject) => {
            this.pending.set(id, {
                resolve: (reply) => {
                    if ("error" in reply) {
                        reject(new Error(reply.error));
                    } else {
                        resolve(reply as CodecReply & { bytes: Uint8Array });
                    }
                },
                reject
            });
            // Referenced only while something is in flight, so an idle codec never keeps the app alive.
            worker.ref();
            worker.postMessage({ id, ...call });
        });
    }

    private started(): Worker {
        if (this.worker) {
            return this.worker;
        }
        const source = import.meta.url.endsWith(".ts");
        // As `database.ts` does it: `.js` beside this file in the app, `.ts` under vitest via tsx.
        const entry = new URL(source ? "./codec-worker.ts" : "./codec-worker.js", import.meta.url);
        const worker = new Worker(entry, {
            workerData: { key: this.sealer.shareable() },
            ...(source && { execArgv: ["--import", "tsx"] }),
            name: "local copy codec"
        });
        worker.unref();
        worker.on("message", (reply: CodecReply) => {
            const waiting = this.pending.get(reply.id);
            this.pending.delete(reply.id);
            if (this.pending.size === 0) {
                worker.unref();
            }
            waiting?.resolve(reply);
        });
        worker.on("error", (error: Error) => {
            this.log.error({ err: error }, "the local copy's codec thread failed");
            this.fail(error);
        });
        worker.on("exit", (code) => {
            // Started again on the next call rather than left dead: the thread holds no state but the
            // key, so there is nothing a fresh one would get wrong.
            if (this.worker === worker) {
                this.worker = undefined;
            }
            this.fail(new Error(`The local copy's codec thread exited (${code})`));
        });
        this.worker = worker;
        return worker;
    }

    private fail(error: Error): void {
        for (const waiting of this.pending.values()) {
            waiting.reject(error);
        }
        this.pending.clear();
    }
}

/** A view, not a copy: what arrives from the thread is a `Uint8Array` over memory it handed over. */
function asBuffer(bytes: Uint8Array): Buffer {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
