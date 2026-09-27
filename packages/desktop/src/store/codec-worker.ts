import { decode, encode } from "@note/compression";
import { parentPort, workerData } from "node:worker_threads";
import type { KeyObject } from "node:crypto";
import { Sealer } from "./crypto.js";
import type { CodecCall, CodecReply } from "./codec.js";

/**
 * The thread `codec.ts` hands a large row's bytes to: compress and seal on the way in, open and
 * decompress on the way out. Nothing else — no database, no state beyond the key — so a call is
 * bytes in and bytes out, and the main process only ever copies them.
 *
 * Its own `Sealer` from the same `KeyObject`, as the database's thread has (`database.ts`). Its
 * nonces come from its own pool: every nonce is random either way, so two pools drawing from the
 * operating system are the same as one.
 */

const sealer = new Sealer((workerData as { key: KeyObject }).key);
const port = parentPort!;

port.on("message", (call: CodecCall) => {
    let reply: CodecReply;
    try {
        if (call.op === "pack") {
            const stored = call.encoding
                ? { encoding: call.encoding, bytes: Buffer.from(call.body) }
                : encode(Buffer.from(call.body), call.contentType);
            reply = { id: call.id, encoding: stored.encoding, bytes: sealer.seal(stored.bytes) };
        } else {
            reply = { id: call.id, bytes: decode(sealer.open(Buffer.from(call.sealed)), call.encoding) };
        }
    } catch (error) {
        port.postMessage({ id: call.id, error: error instanceof Error ? error.message : String(error) });
        return;
    }
    // Handed over rather than copied when the answer owns its memory outright, which a sealed or
    // decompressed buffer of this size does: it is its own allocation, not a slice of a pool.
    const own = reply.bytes.byteOffset === 0 && reply.bytes.byteLength === reply.bytes.buffer.byteLength;
    port.postMessage(reply, own ? [reply.bytes.buffer as ArrayBuffer] : []);
});
