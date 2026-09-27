import { Readable } from "node:stream";
import { decodeBinaryFrame, type Blob } from "@note/protocol";
import { describe, expect, it } from "vitest";
import type { BlobService } from "../src/blobs/service.js";
import type { Logger } from "../src/logger.js";
import { BlobPush } from "../src/ws/blobs.js";
import type { Connection } from "../src/ws/gateway.js";

/**
 * Files on the socket (ADR 0103), without a socket.
 *
 * The peer is faked because what is being tested is the *shape of the conversation*: which frames go
 * out, in what order, and what happens to a file that cannot be read. A real socket would add a
 * second thing that could be wrong to every assertion.
 */
const log = { warn: () => {}, info: () => {}, debug: () => {}, error: () => {} } as unknown as Logger;

const container = "019f0000-0000-7000-8000-0000000000aa";
const blobId = "019f0000-0000-7000-8000-000000000001";

function blob(id: string, size = 5): Blob {
    return {
        id,
        sha256: "a".repeat(64),
        size,
        contentType: "image/png",
        status: "ready",
        safety: "safe",
        extractionStatus: "ready",
        createdAt: "2026-09-08T10:00:00.000Z"
    };
}

/** A peer that answers every ping at once, which is what "keeping up" looks like from here. */
function peer() {
    const json: Record<string, unknown>[] = [];
    const binary: Uint8Array[] = [];
    /** Per binary frame, whether the socket was left to deflate it. */
    const compressed: boolean[] = [];
    const pongs = new Set<(data: Buffer) => void>();
    const socket = {
        readyState: 1,
        OPEN: 1,
        bufferedAmount: 0,
        // Echoes the payload, as a browser and the `ws` package do: a pong that does not carry it is
        // not an acknowledgement (security review 2026-09-17, M4).
        ping: (data: Buffer) => queueMicrotask(() => [...pongs].forEach((listener) => listener(data))),
        on: (event: string, listener: (data: Buffer) => void) => {
            if (event === "pong") {
                pongs.add(listener);
            }
        },
        off: (_event: string, listener: (data: Buffer) => void) => pongs.delete(listener)
    };
    const connection = {
        socket,
        principal: { userId: "019f0000-0000-7000-8000-0000000000ff" },
        sendRaw: (message: unknown) => json.push(message as Record<string, unknown>),
        sendBinary: (frame: Uint8Array, options?: { compress?: boolean }) => {
            binary.push(frame);
            compressed.push(options?.compress !== false);
        }
    } as unknown as Connection;
    return { connection, json, binary, compressed };
}

function service(overrides: Partial<BlobService>): BlobService {
    return overrides as unknown as BlobService;
}

/** What `openContent` answers with, in the shape the HTTP route already reads. */
function opened(bytes: Buffer, contentType = "image/png") {
    return {
        body: Readable.from([bytes]),
        contentType,
        disposition: "inline",
        status: 200 as const,
        contentLength: bytes.length,
        fileLength: bytes.length
    };
}

describe("telling a copy what its containers hold", () => {
    it("sends a listing per readable container, an empty one for a container with no files", async () => {
        const other = "019f0000-0000-7000-8000-0000000000bb";
        const { connection, json } = peer();
        const push = new BlobPush(
            service({
                // What `listEachContainer` answers: an entry for every readable id, empty included.
                listEachContainer: async (_userId, ids) =>
                    new Map(ids.map((id) => [id, id === container ? [blob(blobId)] : []]))
            }),
            log
        );

        await push.announce(connection, [container, other], { since: 0 });

        expect(json).toHaveLength(1);
        /*
         * The empty listing is the point (ADR 0103). Removing a container's last attachment re-pushes
         * its row, and without an empty listing behind it the copy kept the removed file for ever — and
         * could never tell "references nothing" from "was never told".
         */
        expect(json[0]).toEqual({
            channel: "sync",
            type: "blobs",
            items: [
                { containerId: container, blobs: [blob(blobId)] },
                { containerId: other, blobs: [] }
            ]
        });
    });

    it("says nothing when nothing on the page is readable", async () => {
        const { connection, json } = peer();
        const push = new BlobPush(service({ listEachContainer: async () => new Map() }), log);
        await push.announce(connection, [container], { since: 0 });
        expect(json).toEqual([]);
    });

    it("leaves out a container the reader may not see, rather than reporting it", async () => {
        // The ACL filter is inside `listEachContainer`, which answers with what survived it — so a
        // container the reader cannot see is one this never hears about, and a listing frame is not a
        // way to learn which ids exist.
        const { connection, json } = peer();
        const push = new BlobPush(
            service({
                listEachContainer: async (_userId, ids) =>
                    new Map(ids.includes(container) ? [[container, [blob(blobId)]]] : [])
            }),
            log
        );

        await push.announce(connection, ["019f0000-0000-7000-8000-0000000000cc", container], { since: 0 });
        expect((json[0] as { items: { containerId: string }[] }).items.map((item) => item.containerId)).toEqual([
            container
        ]);
    });
});

describe("sending the bytes a copy asked for", () => {
    it("sends the file as binary frames and marks the last one", async () => {
        const { connection, json, binary } = peer();
        const push = new BlobPush(service({ openContent: async () => opened(Buffer.from("hello")) }), log);

        await push.serve(connection, {
            channel: "sync",
            type: "blobFetch",
            items: [{ blobId, containerId: container }]
        });

        expect(json).toEqual([]);
        expect(binary).toHaveLength(1);
        const frame = decodeBinaryFrame(binary[0]!)!;
        expect(frame.header).toEqual({
            channel: "sync",
            type: "blob",
            blobId,
            containerId: container,
            contentType: "image/png",
            last: true
        });
        expect(Buffer.from(frame.payload).toString()).toBe("hello");
    });

    it("sends an empty final frame for an empty file", async () => {
        // A receiver writes nothing until `last` arrives, so a file of nothing with no final frame is
        // one the copy asks for on every connection, for ever.
        const { connection, binary } = peer();
        const push = new BlobPush(service({ openContent: async () => opened(Buffer.alloc(0)) }), log);

        await push.serve(connection, {
            channel: "sync",
            type: "blobFetch",
            items: [{ blobId, containerId: container }]
        });

        const frame = decodeBinaryFrame(binary[0]!)!;
        expect(frame.header).toMatchObject({ last: true });
        expect(frame.payload).toHaveLength(0);
    });

    it("splits a large file into frames, one of which is final", async () => {
        /*
         * The chunk is not about the socket's 8 MiB ceiling. A frame sits in the send buffer ahead of
         * everything queued behind it, including the CRDT delta of whatever somebody is typing while
         * their machine copies, so what is bounded here is how long a keystroke waits.
         */
        const { connection, binary } = peer();
        const bytes = Buffer.alloc(600 * 1024, 7);
        const push = new BlobPush(service({ openContent: async () => opened(bytes) }), log);

        await push.serve(connection, {
            channel: "sync",
            type: "blobFetch",
            items: [{ blobId, containerId: container }]
        });

        const frames = binary.map((raw) => decodeBinaryFrame(raw)!);
        expect(frames.length).toBeGreaterThan(1);
        expect(frames.filter((frame) => frame.header.type === "blob" && frame.header.last)).toHaveLength(1);
        expect(frames.at(-1)!.header).toMatchObject({ last: true });
        expect(Buffer.concat(frames.map((frame) => Buffer.from(frame.payload)))).toEqual(bytes);
    });

    it("sends a compressed file as it is stored to a copy that asked for that, and plain to one that did not", async () => {
        // Compressed once, by the server's sweep, and not again by every machine that copies it.
        const asked: (boolean | undefined)[] = [];
        const frameOf = Buffer.from("(a zstd frame)");
        const push = new BlobPush(
            service({
                openContent: async (_actor, _id, _container, options) => {
                    asked.push(options.stored);
                    return options.stored
                        ? { ...opened(frameOf, "application/pdf"), fileLength: 4096, encoding: "zstd" as const }
                        : opened(Buffer.from("the plain file"), "application/pdf");
                }
            }),
            log
        );

        const modern = peer();
        await push.serve(modern.connection, {
            channel: "sync",
            type: "blobFetch",
            items: [{ blobId, containerId: container }],
            encodings: ["zstd"]
        });
        const frame = decodeBinaryFrame(modern.binary[0]!)!;
        expect(frame.header).toMatchObject({ type: "blob", encoding: "zstd", last: true });
        expect(Buffer.from(frame.payload)).toEqual(frameOf);
        // Not deflated a second time by the socket: it cannot shrink a zstd frame.
        expect(modern.compressed).toEqual([false]);

        // A core from before the field exists asks without it, and gets exactly what it always got.
        const older = peer();
        await push.serve(older.connection, {
            channel: "sync",
            type: "blobFetch",
            items: [{ blobId, containerId: container }]
        });
        const plain = decodeBinaryFrame(older.binary[0]!)!;
        expect(plain.header).not.toHaveProperty("encoding");
        expect(Buffer.from(plain.payload).toString()).toBe("the plain file");
        expect(older.compressed).toEqual([true]);
        expect(asked).toEqual([true, false]);
    });

    it("leaves a PNG to the socket undeflated, since it is compressed already", async () => {
        const { connection, compressed } = peer();
        const push = new BlobPush(service({ openContent: async () => opened(Buffer.from("png")) }), log);
        await push.serve(connection, {
            channel: "sync",
            type: "blobFetch",
            items: [{ blobId, containerId: container }]
        });
        expect(compressed).toEqual([false]);
    });

    it("measures the push ceiling against the file, not the compressed bytes on the wire", async () => {
        const { connection, json, binary } = peer();
        const small = { ...opened(Buffer.alloc(10)), fileLength: 200 * 1024 * 1024, encoding: "zstd" as const };
        const push = new BlobPush(service({ openContent: async () => small }), log);
        await push.serve(connection, {
            channel: "sync",
            type: "blobFetch",
            items: [{ blobId, containerId: container }],
            encodings: ["zstd"]
        });
        expect(binary).toEqual([]);
        expect(json).toEqual([{ channel: "sync", type: "blobMissing", blobId, containerId: container }]);
    });

    it("says the bytes are not coming when the guard refuses them", async () => {
        // Silence would be one slot of the asker's queue held for ever, and a copy that stops making
        // progress with nothing anywhere saying why.
        const { connection, json, binary } = peer();
        const push = new BlobPush(
            service({
                openContent: async () => {
                    throw new Error("No such blob");
                }
            }),
            log
        );

        await push.serve(connection, {
            channel: "sync",
            type: "blobFetch",
            items: [{ blobId, containerId: container }]
        });

        expect(binary).toEqual([]);
        expect(json).toEqual([{ channel: "sync", type: "blobMissing", blobId, containerId: container }]);
    });

    it("refuses a file too big to push, and says so rather than sending part of it", async () => {
        const { connection, json, binary } = peer();
        const huge = { ...opened(Buffer.alloc(1)), contentLength: 200 * 1024 * 1024, fileLength: 200 * 1024 * 1024 };
        const push = new BlobPush(service({ openContent: async () => huge }), log);

        await push.serve(connection, {
            channel: "sync",
            type: "blobFetch",
            items: [{ blobId, containerId: container }]
        });

        expect(binary).toEqual([]);
        expect(json).toEqual([{ channel: "sync", type: "blobMissing", blobId, containerId: container }]);
    });

    it("carries on to the next file after one it could not read", async () => {
        const second = "019f0000-0000-7000-8000-000000000002";
        const { connection, json, binary } = peer();
        const push = new BlobPush(
            service({
                openContent: async (_actor, id) => {
                    if (id === blobId) {
                        throw new Error("gone");
                    }
                    return opened(Buffer.from("ok"));
                }
            }),
            log
        );

        await push.serve(connection, {
            channel: "sync",
            type: "blobFetch",
            items: [
                { blobId, containerId: container },
                { blobId: second, containerId: container }
            ]
        });

        expect(json).toHaveLength(1);
        expect(decodeBinaryFrame(binary[0]!)!.header).toMatchObject({ blobId: second, last: true });
    });
});

/**
 * **One frame's files at a time, per connection** (M3, the 2026-09-08 protocol review).
 *
 * A copy asks for eight files and asks again as each arrives, so a fetch landing while another is
 * streaming is the ordinary case rather than abuse — they queue. What nothing counted before was how
 * many could run *beside* each other: a client sending fetch frames in a loop had that many reads of
 * the object store open at once, all writing 256 KiB pieces into one send buffer, on the read path
 * that has left the HTTP rate limiter behind on purpose.
 */
describe("what bounds a peer that keeps asking", () => {
    const pairs = Array.from({ length: 9 }, (_, index) => ({
        blobId: `019f0000-0000-7000-8000-00000000010${index}`,
        containerId: container
    }));

    it("runs one fetch frame at a time and answers the rest past the bound", async () => {
        const { connection, json } = peer();
        let opened = 0;
        let release = () => {};
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });

        const push = new BlobPush(
            service({
                openContent: async () => {
                    opened += 1;
                    await held;
                    return {
                        body: Readable.from([Buffer.from("x")]),
                        contentType: "image/png",
                        disposition: "inline",
                        status: 200 as const,
                        contentLength: 1
                    };
                }
            }),
            log
        );

        const frames = pairs.map((pair) =>
            push.serve(connection, { channel: "sync", type: "blobFetch", items: [pair] })
        );
        await new Promise((resolve) => setTimeout(resolve, 0));

        // One read of the store, however many frames arrived.
        expect(opened).toBe(1);
        // And the ninth, which is past what may wait, was *told* rather than dropped: the asker holds
        // a slot of its own queue per pair and frees it on an answer, so silence would be a stall.
        expect(json.filter((frame) => frame.type === "blobMissing")).toEqual([
            { channel: "sync", type: "blobMissing", blobId: pairs[8]!.blobId, containerId: container }
        ]);

        release();
        await Promise.all(frames);
        // The eight that were let in all ran, in their turn.
        expect(opened).toBe(8);
    });
});
