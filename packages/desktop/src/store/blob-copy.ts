import type { StoredEncoding } from "@note/compression";
import { url, type Blob } from "@note/protocol";
import type { Logger } from "../logger.js";

/**
 * The receiving end of the file push (ADR 0103).
 *
 * ### What it is for
 *
 * A copy that holds every container and none of their files is a copy that looks finished and is
 * not: every container opens, and every picture in every one of them is a 503. That is what happened
 * once the container push (ADR 0103) became fast — the rows arrived over the socket in a minute and
 * the files came down a rate-limited HTTP walk over the following hours, and in between the app was
 * confidently wrong about what it could show.
 *
 * ### Listings arrive; bytes are asked for
 *
 * The server sends what each container references as the rows go out. This works out which of those
 * bytes are not here — a question only this side can answer, because a blob is content-addressed and
 * the same object is listed under every container that references it — and asks for them a few at a
 * time.
 *
 * **Nothing is written until the last piece arrives.** A file is reassembled in memory and stored in
 * one go, so a connection that drops half way through leaves no partial file behind. There is no
 * resume *within* a file and there does not need to be one: the unit is a file, and the ones big
 * enough for that to matter are the ones neither end will accept.
 *
 * What does resume is the **queue**, and it has to, because it lives in memory and the server
 * re-announces only the listings of containers that have changed — so after a launch nothing would
 * ever mention again the file that never arrived. {@link BlobCopy.sweep} re-derives it from what is
 * already on disk: the listings are there, the store knows what it holds, and the difference is the
 * work left.
 *
 * ### Where things are written
 *
 * Under the URLs the shell asks at, not under keys of this class's own devising. `store/offline.ts`
 * answers `blobContent` from the copy by looking up the exact address a client would have fetched it
 * from — `containerId` in the query string and all — so a body written anywhere else is a body
 * nothing will ever read. `keep` is the proxy's own, which means the listing also reaches the
 * projection, which is what fills `container_blob`, which is what answers `blob` offline.
 */

/**
 * How many files are asked for at once.
 *
 * The server serves one request frame in order, so this is the depth of the pipeline rather than a
 * parallelism: while the last of a batch is on the wire the first of the next is already being read
 * out of the object store. Small, because every one of these is bytes queued ahead of whatever the
 * person using the app is doing, and the push already paces itself against this peer's pongs.
 */
const askAtOnce = 8;

/**
 * The largest file this copy will take over the socket.
 *
 * The same ceiling `storableBytes` (origin/wire.ts) applies to a proxied response, for the same reason: a
 * body larger than this is not kept, so accepting one here would be minutes of socket time spent
 * assembling something that is then dropped. The server has the same number and refuses first; this
 * is the belt to that pair of braces, because the two processes are versioned separately.
 */
const largestBytes = 64 * 1024 * 1024;

/** Rows of `container_blob` read per round of the sweep. See {@link BlobCopy.sweep}. */
const sweptPerRound = 2_000;

export interface BlobCopyOptions {
    /**
     * Whether this machine wants the files at all — "Everything", and only that.
     *
     * "Nothing" keeps no copy, so there is nowhere to put them. "What you have opened" is a *bounded*
     * copy, newest first, that drops the oldest when it fills: pushing every file on the instance into
     * it would fill the limit with things nobody has looked at and evict the ones they have, which is
     * the opposite of what that setting says. So the file push belongs to the one mode whose promise
     * is that the server being down does not stop you.
     */
    wanted(): boolean;
    /**
     * Which of these paths the copy already holds, without unsealing any of them.
     *
     * A set rather than a predicate, because {@link BlobCopy.sweep} asks about every file this
     * machine has ever been told about and it runs on every welcome frame. One question per file was
     * twenty thousand prepared statements per reconnection on a copy of twenty thousand files; the
     * store answers five hundred at a time (`LocalStore.holdsAll`).
     */
    holds(paths: readonly string[]): Set<string>;
    /**
     * Writes a body under the URL a client would have fetched it from — the proxy's own `keep`.
     * `encoding`, when set, is the form the server sent the bytes in, to be stored as it is.
     */
    keep(path: string, contentType: string, body: Buffer, encoding?: StoredEncoding): void;
    /** Sends a fetch frame, or answers false when there is no server to send it to. */
    ask(items: { blobId: string; containerId: string }[]): boolean;
    /**
     * A page of every blob this machine has been told about, from the listings already on disk.
     *
     * Absent where there is no local database, in which case the sweep below does nothing and this
     * connection's own listings are all there is to go on.
     */
    listed?(
        after: { containerId: string; blobId: string } | undefined,
        limit: number
    ): Promise<{ containerId: string; blobId: string }[]>;
    log: Logger;
}

/** One file on its way in. */
interface Arriving {
    contentType: string;
    /** As the first piece said. See `encoding` on the binary header. */
    encoding: StoredEncoding | undefined;
    pieces: Buffer[];
    bytes: number;
}

/**
 * The files half of the copy (ADR 0103): asks the socket for the bytes of every file a listing
 * names and the copy does not hold.
 */
export class BlobCopy {
    /** `blobId|containerId` for everything wanted and not yet asked for, oldest first. */
    private readonly queue: { blobId: string; containerId: string }[] = [];
    /** The same keys, as a set, so a listing that repeats a blob does not queue it twice. */
    private readonly queued = new Set<string>();
    /** Asked for and not yet answered, whether or not any bytes have arrived. */
    private readonly outstanding = new Map<string, Arriving | undefined>();
    private copied = 0;
    private bytes = 0;

    constructor(private readonly options: BlobCopyOptions) {}

    /**
     * What a batch of containers holds, as the server just said.
     *
     * The listing is written whether or not anything is missing: it is the answer to
     * `GET /api/containers/:id/blobs`, the shell asks for it to draw an attachment card, and it is
     * what the projection reads to record which container each blob belongs to.
     */
    listings(items: readonly { containerId: string; blobs: readonly Blob[] }[]): void {
        if (!this.options.wanted()) {
            return;
        }
        for (const item of items) {
            try {
                this.options.keep(
                    url("containerBlobs", { id: item.containerId }),
                    "application/json",
                    Buffer.from(JSON.stringify(item.blobs))
                );
            } catch (error) {
                this.options.log.warn({ err: error, containerId: item.containerId }, "could not keep a blob listing");
            }
            const wanted = item.blobs.filter((blob) => {
                const key = keyOf(blob.id, item.containerId);
                return blob.size <= largestBytes && !this.queued.has(key) && !this.outstanding.has(key);
            });
            const held = this.options.holds(
                wanted.map((blob) => url("blobContent", { id: blob.id }, { containerId: item.containerId }))
            );
            for (const blob of wanted) {
                if (held.has(url("blobContent", { id: blob.id }, { containerId: item.containerId }))) {
                    continue;
                }
                this.queued.add(keyOf(blob.id, item.containerId));
                this.queue.push({ blobId: blob.id, containerId: item.containerId });
            }
        }
        this.pump();
    }

    /** One piece of a file. Kept in memory until the piece marked `last` says the file is whole. */
    piece(
        header: { blobId: string; containerId: string; contentType: string; last: boolean; encoding?: StoredEncoding },
        payload: Uint8Array
    ): void {
        const key = keyOf(header.blobId, header.containerId);
        if (!this.outstanding.has(key)) {
            // Bytes for something this copy did not ask for — a second connection's answer arriving
            // after a reset, most likely. Dropped rather than written: what is not wanted is not kept.
            return;
        }
        const held = this.outstanding.get(key) ?? {
            contentType: header.contentType,
            encoding: header.encoding,
            pieces: [],
            bytes: 0
        };
        held.pieces.push(Buffer.from(payload));
        held.bytes += payload.length;
        if (held.bytes > largestBytes) {
            this.options.log.warn({ blobId: header.blobId }, "a pushed file went past what the copy will hold");
            this.finish(key);
            return;
        }
        if (!header.last) {
            this.outstanding.set(key, held);
            return;
        }

        try {
            this.options.keep(
                url("blobContent", { id: header.blobId }, { containerId: header.containerId }),
                held.contentType,
                held.pieces.length === 1 ? held.pieces[0]! : Buffer.concat(held.pieces, held.bytes),
                held.encoding
            );
            this.copied += 1;
            this.bytes += held.bytes;
        } catch (error) {
            this.options.log.warn({ err: error, blobId: header.blobId }, "could not keep a pushed file");
        }
        this.finish(key);
    }

    /** The server will not send these bytes. The slot is freed and nothing is asked for again. */
    missing(blobId: string, containerId: string): void {
        this.finish(keyOf(blobId, containerId));
    }

    /**
     * The connection has gone.
     *
     * Half-arrived files are dropped — nothing partial was ever written, so there is nothing to undo —
     * and what was outstanding goes back on the queue, because the next connection's listings will
     * name it again anyway and asking twice is cheaper than the copy quietly missing a file. The
     * queue itself is kept: the same server, the same account, the same gap.
     */
    reset(): void {
        for (const key of this.outstanding.keys()) {
            if (!this.queued.has(key)) {
                const [blobId = "", containerId = ""] = key.split("|");
                this.queued.add(key);
                this.queue.push({ blobId, containerId });
            }
        }
        this.outstanding.clear();
    }

    /**
     * Works out what is still missing from the listings already on disk, and asks for it.
     *
     * **This is what makes an interrupted copy resume.** The queue lives in memory and dies with the
     * process, and the server re-announces the listings only of containers that have *changed* — so
     * after a launch, or after a connection that dropped half way through a workspace, nothing would
     * ever mention again the file that never arrived. The listings are on disk, the store knows what
     * it holds, and the difference is the work left.
     *
     * Run per connection, once the app has one. It is a keyset walk over a table this machine owns:
     * on a copy that is complete it reads the ids, finds every one held, and asks for nothing.
     */
    async sweep(): Promise<void> {
        const listed = this.options.listed;
        if (!listed || !this.options.wanted()) {
            return;
        }
        let after: { containerId: string; blobId: string } | undefined;
        for (;;) {
            const page = await listed(after, sweptPerRound);
            if (page.length === 0) {
                return;
            }
            after = page[page.length - 1];
            /*
             * **The whole page's worth of "do I have this" in one question.**
             *
             * It was one per file, and this loop is the reason ADR 0103 needed amending: the sweep
             * runs on every welcome — so every launch, and every reconnection on a link that flaps —
             * and a copy of twenty thousand files therefore ran twenty thousand statements against a
             * store measured in gigabytes to discover, nearly always, that nothing was missing.
             * Asked first and in one go, so the loop below is a set lookup.
             */
            const wanted = page.filter((row) => {
                const key = keyOf(row.blobId, row.containerId);
                return !this.queued.has(key) && !this.outstanding.has(key);
            });
            const held = this.options.holds(
                wanted.map((row) => url("blobContent", { id: row.blobId }, { containerId: row.containerId }))
            );
            for (const row of wanted) {
                if (held.has(url("blobContent", { id: row.blobId }, { containerId: row.containerId }))) {
                    continue;
                }
                this.queued.add(keyOf(row.blobId, row.containerId));
                this.queue.push(row);
            }
            this.pump();
            if (page.length < sweptPerRound) {
                return;
            }
        }
    }

    /** What this has done, for the settings panel. */
    progress(): { copied: number; bytes: number; waiting: number } {
        return { copied: this.copied, bytes: this.bytes, waiting: this.queue.length + this.outstanding.size };
    }

    /** Sends what the pipeline has room for, and stops when there is nowhere to send it. */
    private pump(): void {
        const room = askAtOnce - this.outstanding.size;
        if (room <= 0 || this.queue.length === 0) {
            return;
        }
        const asking = this.queue.splice(0, room);
        for (const item of asking) {
            this.queued.delete(keyOf(item.blobId, item.containerId));
            this.outstanding.set(keyOf(item.blobId, item.containerId), undefined);
        }
        if (!this.options.ask(asking)) {
            // No server. Put them back exactly as they were, so the next connection asks for them.
            for (const item of asking.reverse()) {
                const key = keyOf(item.blobId, item.containerId);
                this.outstanding.delete(key);
                this.queued.add(key);
                this.queue.unshift(item);
            }
        }
    }

    private finish(key: string): void {
        this.outstanding.delete(key);
        this.pump();
    }
}

function keyOf(blobId: string, containerId: string): string {
    return `${blobId}|${containerId}`;
}
