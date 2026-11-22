import { worthAttempting } from "@note/compression";
import {
    encodeBinaryFrame,
    type BinaryHeaderInput,
    type Blob,
    type SyncBlobFetch,
    type SyncBlobs
} from "@note/protocol";
import type { BlobService } from "../blobs/service.js";
import type { Logger } from "../logger.js";
import type { Connection } from "./gateway.js";
import { acknowledged, type Quiet } from "./pacing.js";

/**
 * Files, pushed (ADR 0103).
 *
 * ### The hole this fills
 *
 * ADR 0103 moved containers onto the socket and left their **contents** on HTTP, where the desktop
 * walk had always fetched them. That was invisible for as long as both halves ran: a machine set to
 * "Everything" got its rows from the push and its files from the walk, and ended up with both.
 *
 * It stopped being invisible the moment the push was fast. A copy that fills in a minute over the
 * socket and then waits hours for a rate-limited HTTP walk to fetch its images is, for those hours, a
 * copy that **looks complete and is not** — every container present, every picture in every one of
 * them a 503. That was the report: "all containers were downloaded correctly, but not the blob
 * storage files needed for them to work".
 *
 * So the files come the same way the rows do, off the same connection, paced by the same
 * acknowledgement, and a copy is finished when the socket says it is.
 *
 * ### Listings are pushed; bytes are asked for
 *
 * Two frames rather than one, and the asymmetry is the design.
 *
 * A **listing** is small, and the server knows which containers it has just sent — so it sends what
 * each of them references without being asked. **Bytes** are neither. A blob is content-addressed and
 * shared: the same object is listed under every container that references it, a mail thread's
 * signature image is one object listed forty times, and the receiver is usually holding most of what
 * it is being told about. Only the receiver knows which. Pushing every byte of a listing would send a
 * workspace's worth of files to a machine that wanted a dozen of them.
 *
 * So the copy asks, a few at a time, and asks again as they arrive — which also makes the queue
 * *its* problem rather than this process's, and makes an interrupted copy resume by simply asking
 * again for what it still has not got.
 *
 * ### Everything goes through the guard
 *
 * `listForContainer` and `openContent` are the same two methods `GET /api/containers/:id/blobs` and
 * `GET /api/blobs/:id/content` call, with the same actor. Nothing here reimplements a permission
 * check, and nothing here can serve bytes the HTTP route would refuse — including the rule that makes
 * a blob reachable only *through* a container that references it, which is what stops a fetch frame
 * being a way to read somebody else's file by naming its id.
 */

/** How many listings ride in one frame. A listing is a handful of small objects; this is JSON. */
const listingsPerFrame = 100;

/**
 * Bytes per binary frame.
 *
 * Far below the socket's 8 MiB `maxPayload`, and the ceiling is not the reason. A frame sits in the
 * send buffer ahead of everything queued behind it, and one of those things is the CRDT delta of
 * whatever somebody is typing while their machine copies — so the question is not "what fits" but
 * "how long may a keystroke wait". A quarter of a megabyte is about two seconds on a slow link and
 * imperceptible on a fast one, and a peer is asked to acknowledge between every one.
 */
const bytesPerFrame = 256 * 1024;

/**
 * The largest file that will be pushed down the socket at all.
 *
 * Above it the bytes stay on HTTP, where a range request can resume and a browser can stream. The
 * number is `storableBytes` from the desktop's own proxy, and deliberately the same one: that is the
 * size above which the local store declines to keep a response at all, so pushing more would be an
 * hour of this loop's time spent on bytes the other end is going to throw away. What you cannot read
 * offline is a video you have watched once.
 */
const largestPushedBytes = 64 * 1024 * 1024;

/**
 * Fetch frames allowed to wait behind the one being served, per connection (M3, the 2026-09-08
 * protocol review).
 *
 * A copy asks for eight files and asks again as each arrives, so a second frame landing while the
 * first is still streaming is the ordinary case rather than abuse — which is why these queue instead
 * of being refused. What they must not do is run *beside* each other: nothing counted them before,
 * so a client that sent fetch frames in a loop had that many object-store reads open at once, each
 * writing 256 KiB pieces into the same send buffer.
 *
 * Eight is well above what the shipped copy can have outstanding (it asks in batches of eight and
 * holds at most eight files) and far below anything that costs this process memory, since a waiting
 * frame is a list of ids.
 */
const queuedFramesPerConnection = 8;

/** A file `openContent` answered with bytes — never a 304 here, since nothing asks conditionally. */
type OpenedBlob = Extract<Awaited<ReturnType<BlobService["openContent"]>>, { status: 200 | 206 }>;

/** The header of one `blob` frame of an opened file; `last` only on the final piece. */
function blobHeader(opened: OpenedBlob, blobId: string, containerId: string, last: boolean): BinaryHeaderInput {
    return {
        channel: "sync",
        type: "blob",
        blobId,
        containerId,
        contentType: opened.contentType,
        last,
        ...(opened.encoding && { encoding: opened.encoding })
    };
}

/** Serves `blobFetch` frames: files over the socket, queued per connection (ADR 0103). */
export class BlobPush {
    /** The fetch frame being served on each connection, and what is queued behind it. */
    private readonly serving = new WeakMap<Connection, Promise<void>>();
    private readonly queued = new WeakMap<Connection, number>();

    constructor(
        private readonly blobs: BlobService,
        private readonly log: Logger
    ) {}

    /**
     * Tells one connection what a page of containers holds.
     *
     * One walk and one query for the whole page — see `BlobService.listEachContainer`. The
     * per-container form would be a permission walk each, which for a page of a thousand is a
     * thousand walks to answer a question the copy asked once.
     *
     * **A container with no files is sent an empty listing** (ADR 0103). This used to send nothing
     * for it, on the reasoning that the receiver learns what a container holds from a listing or not
     * at all — which is exactly the problem. Removing the last attachment touches the container, the
     * row is re-pushed, and then no listing follows, so the copy went on drawing the file that had
     * been removed; and a copy could never tell "references nothing" from "never told". An empty
     * listing is a few dozen bytes and is the only way either of those can be said.
     *
     * A container the reader cannot see, or one that has gone since its row was sent, still produces
     * no entry: absence is how every other read in the platform answers that, and a listing frame is
     * not the place to start saying which ids exist.
     */
    async announce(connection: Connection, containerIds: readonly string[], quiet: Quiet): Promise<void> {
        const listings = await this.blobs.listEachContainer(connection.principal.userId, containerIds);
        const items: { containerId: string; blobs: Blob[] }[] = [...listings].map(([containerId, blobs]) => ({
            containerId,
            blobs
        }));
        if (items.length === 0) {
            // Nothing on this page is readable any more. Nothing to say, and nothing to wait for.
            return;
        }

        for (let index = 0; index < items.length; index += listingsPerFrame) {
            const frame: SyncBlobs = {
                channel: "sync",
                type: "blobs",
                items: items.slice(index, index + listingsPerFrame)
            };
            connection.sendRaw(frame);
            // Between frames, not after the last one. What an acknowledgement buys is the right to
            // send the *next* thing; waiting for one with nothing left to send is a round trip of
            // latency added to a single-container announce, which is the common case by far.
            if (
                index + listingsPerFrame < items.length &&
                !(await acknowledged(connection, quiet, this.log, "blobs"))
            ) {
                return;
            }
        }
    }

    /**
     * Sends the bytes a copy asked for, one file at a time.
     *
     * **One at a time, and in order**, because the receiver reassembles a file from consecutive
     * frames: interleaving two would need a sequence number on every chunk and a reassembly table on
     * the other side, to save nothing at all. What bounds the wait for everything else on this socket
     * is the chunk, not the file.
     *
     * A peer that has asked for eight files and is sent eight files asks for eight more; a peer that
     * disconnects half way through one asks for it again on the next connection, because it never
     * wrote a partial file down.
     *
     * **The frames themselves are serialised**, and only the frames: a fetch arriving while one is
     * streaming waits for it rather than opening a second read of the store beside it, and past
     * {@link queuedFramesPerConnection} waiting frames the rest are answered `blobMissing` so the
     * asker's own queue keeps moving.
     */
    async serve(connection: Connection, request: SyncBlobFetch): Promise<void> {
        const waiting = this.queued.get(connection) ?? 0;
        if (waiting >= queuedFramesPerConnection) {
            // Told, not dropped. The asker holds a slot of its own queue per pair it has asked for
            // and frees it on an answer; silence here would be that slot held until the connection
            // ends, which is the shape of stall ADR 0103 exists to avoid.
            for (const item of request.items) {
                connection.sendRaw({
                    channel: "sync",
                    type: "blobMissing",
                    blobId: item.blobId,
                    containerId: item.containerId
                });
            }
            return;
        }

        this.queued.set(connection, waiting + 1);
        const mine = (this.serving.get(connection) ?? Promise.resolve())
            .then(() => this.stream(connection, request))
            .catch((error: unknown) => {
                this.log.warn({ err: error }, "a file push did not finish");
            })
            .finally(() => {
                this.queued.set(connection, (this.queued.get(connection) ?? 1) - 1);
            });
        this.serving.set(connection, mine);
        return mine;
    }

    /** One fetch frame's files, in order. Serialised per connection by {@link serve}. */
    private async stream(connection: Connection, request: SyncBlobFetch): Promise<void> {
        const quiet: Quiet = { since: 0 };
        for (const item of request.items) {
            if (connection.socket.readyState !== connection.socket.OPEN) {
                return;
            }
            const stored = request.encodings?.includes("zstd") ?? false;
            if (!(await this.serveOne(connection, item.blobId, item.containerId, quiet, stored))) {
                return;
            }
        }
    }

    /** Returns false when the socket has gone and there is no point continuing with the rest. */
    private async serveOne(
        connection: Connection,
        blobId: string,
        containerId: string,
        quiet: Quiet,
        stored: boolean
    ): Promise<boolean> {
        const actor = connection.principal.userId;
        let opened: Awaited<ReturnType<BlobService["openContent"]>> | undefined;
        try {
            /*
             * Exactly the request the HTTP walk made — no range, no `download` — because the receiver
             * stores what comes back under the URL that walk fetched it from, and a copy is keyed by
             * the address a client would ask at.
             *
             * The `contentType` is therefore the one the platform *would have served* rather than the
             * one that was uploaded: `openContent` answers `application/octet-stream` for anything a
             * browser cannot be trusted to render, and a copy that answered `text/html` for a file the
             * server refuses to answer `text/html` for would be that hole reopened on this side of the
             * network.
             */
            //
            // `stored` when the asker keeps compressed bytes: then a file the sweep has compressed goes
            // out as the frame it is in the bucket — no decompression here, no compression there, and
            // fewer bytes on the wire in between.
            opened = await this.blobs.openContent(actor, blobId, containerId, { download: false, stored });
        } catch {
            // Not readable through that container, or gone. The asker is told so it can stop waiting.
            connection.sendRaw({ channel: "sync", type: "blobMissing", blobId, containerId });
            return true;
        }

        if (opened.status === 304) {
            // Unreachable — nothing above asks conditionally — and here only so the type says so.
            return true;
        }
        // The file's length, not what is on the wire: the ceiling is what the copy will keep, and it
        // keeps files. A 100 MiB log that compressed to 10 MiB is still a 100 MiB file there.
        if (opened.fileLength > largestPushedBytes) {
            opened.body.destroy();
            this.log.info({ blobId, bytes: opened.fileLength }, "too big to push; left on HTTP");
            connection.sendRaw({ channel: "sync", type: "blobMissing", blobId, containerId });
            return true;
        }
        return this.pushInFrames(connection, opened, blobId, containerId, quiet);
    }

    /**
     * Streams an opened file as frame-sized `blob` frames, each acknowledged, and destroys its body.
     * Returns false when the peer has stopped reading; a file that could not be read is `blobMissing`.
     */
    private async pushInFrames(
        connection: Connection,
        opened: OpenedBlob,
        blobId: string,
        containerId: string,
        quiet: Quiet
    ): Promise<boolean> {
        /*
         * Read into frame-sized pieces rather than forwarded chunk for chunk. What the store hands
         * back is sized by however the object arrived — often 64 KiB, sometimes one buffer for the
         * whole file — and neither of those is the size that decides how long a keystroke waits.
         */
        let held: Buffer[] = [];
        let heldBytes = 0;
        let total = 0;

        /*
         * Not deflated by the socket when the bytes are compressed already — a zstd frame, or a JPEG —
         * because permessage-deflate would spend this process's CPU on every piece to shrink nothing.
         */
        const compress = opened.encoding !== "zstd" && worthAttempting(opened.contentType);

        /** One frame, and then the peer's leave to send another. False means it has stopped reading. */
        const send = async (payload: Buffer, last: boolean): Promise<boolean> => {
            connection.sendBinary(encodeBinaryFrame(blobHeader(opened, blobId, containerId, last), payload), {
                compress
            });
            return acknowledged(connection, quiet, this.log, "blobs");
        };

        try {
            for await (const chunk of opened.body) {
                const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
                total += piece.length;
                if (total > largestPushedBytes) {
                    // A store that did not declare a length. The ceiling still applies, and nothing
                    // partial is ever written down because `last` has not been sent.
                    connection.sendRaw({ channel: "sync", type: "blobMissing", blobId, containerId });
                    return true;
                }
                held.push(piece);
                heldBytes += piece.length;
                while (heldBytes >= bytesPerFrame) {
                    const one = Buffer.concat(held, heldBytes);
                    held = [one.subarray(bytesPerFrame)];
                    heldBytes = held[0]!.length;
                    if (!(await send(one.subarray(0, bytesPerFrame), false))) {
                        return false;
                    }
                }
            }
        } catch (error) {
            this.log.warn({ err: error, blobId }, "could not read a blob for the socket");
            // No `last` has been sent, so the receiver has nothing to write down and will ask again.
            connection.sendRaw({ channel: "sync", type: "blobMissing", blobId, containerId });
            return true;
        } finally {
            opened.body.destroy();
        }

        // The tail, always — including for an empty file, whose one frame is empty and final. A file
        // of nothing is still a file, and a receiver that never got a `last` would ask for it for ever.
        return send(held.length === 1 ? held[0]! : Buffer.concat(held, heldBytes), true);
    }
}
