import {
    decompressStream,
    encodeAsync,
    parseRange,
    sliceStream,
    worthAttempting,
    worthKeeping,
    type StoredEncoding
} from "@note/compression";
import { matchesEtag } from "../http/etag.js";
import type { Blob, BlobSafety, CreateUploadRequest, UploadTicket } from "@note/protocol";
import { blobContentDisposition } from "@note/protocol";
import { and, desc, eq, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { createHash, type Hash } from "node:crypto";
import { Transform, type Readable } from "node:stream";
import { uuidv7 } from "uuidv7";
import type { Actor } from "../auth/principal.js";
import type { Config } from "../config.js";
import type { AclService } from "../containers/acl.js";
import type { ContainerChangeEvent } from "../containers/service.js";
import type { Database, Queryable } from "../db/index.js";
import { blobAliases, blobReferences, blobs, containers, type BlobRow } from "../db/schema.js";
import { AppError, badRequest, conflict, notFound } from "../http/errors.js";
import type { Jobs } from "../jobs/queue.js";
import type { Logger } from "../logger.js";
import { extractText } from "./extract.js";
import { BlobStorage } from "./storage.js";

/**
 * Blobs (Note.md §3.4, §7.2): content-addressed bytes in object storage, reference-counted by the
 * containers that hold them.
 *
 * Access is always asked *through a container*. A blob has no ACL of its own — deduplication means the
 * same object can belong to a mail attachment and to a file container owned by someone else — so every
 * method takes the container the caller claims to be reading it through, checks that the reference
 * exists, and then goes through the one guard like everything else (CLAUDE.md §4.2).
 *
 * Two invariants hold everything else together:
 *
 * - **Only a `ready` blob is served, deduplicated against or listed.** The digest is the uploader's
 *   claim until the platform has hashed the bytes on their way through; believing it earlier would
 *   let one account decide what another account's file contains (ADR 0005).
 * - **`refcount` counts the containers referencing bytes that exist.** A `blob_reference` row is
 *   written the moment an upload is requested, so the role survives until the bytes arrive, but it
 *   only starts counting when the blob turns `ready` — which is exactly what makes an upload that was
 *   abandoned halfway look like an orphan to the collector, with no second rule to say so.
 */
export class BlobService {
    constructor(
        private readonly db: Database,
        private readonly storage: BlobStorage,
        private readonly acl: AclService,
        private readonly jobs: Jobs,
        private readonly config: Config,
        private readonly log: Logger
    ) {}

    /** Registers the background handlers this service owns (text extraction, orphan collection). */
    start(): void {
        this.jobs.register("extract", ({ blobId }) => this.runExtraction(blobId));
        this.jobs.register("gc", async () => {
            await this.collectOrphans();
        });
        this.jobs.register("compact", async () => {
            await this.compact();
        });

        // The repeating sweep is a local interval rather than a BullMQ repeat: scheduling one would
        // mean reaching past the `Jobs` interface into the queue implementation, and the job it
        // produces is keyed, so several instances ticking at once still enqueue one sweep. Unreferenced
        // so it can never be the reason a process — or a test run — refuses to exit.
        setInterval(() => {
            void this.jobs.enqueue("gc", {}, { key: "gc" });
        }, gcSweepIntervalMs).unref();

        // Compaction ticks on its own clock, faster than the collector: a fresh instance has every
        // blob it has ever stored to get through, a batch at a time, and an hour a batch would take
        // a week over a corpus this sweep can clear in an afternoon. Keyed like `gc`, so several
        // instances ticking produce one sweep rather than one each.
        if (this.config.BLOB_COMPACTION_ENABLED) {
            setInterval(() => {
                void this.jobs.enqueue("compact", {}, { key: "compact" });
            }, compactionSweepIntervalMs).unref();
        }
    }

    /** Step one of an upload: quota and size checks, and where to send the bytes. */
    async requestUpload(actor: Actor, request: CreateUploadRequest): Promise<UploadTicket> {
        await this.acl.requireActor(actor, request.containerId, "edit");
        if (request.size > this.config.MAX_UPLOAD_BYTES) {
            throw badRequest(`This file is larger than the ${this.config.MAX_UPLOAD_BYTES} byte upload limit`);
        }

        // A name the caller has already handed out (ADR 0227). It may be this very upload asked again
        // — a queue replaying a ticket whose answer it never saw — which is the ordinary retry, and it
        // may name bytes this instance already holds under another id, which becomes an alias below.
        // What it may never do is name *different* bytes: that would be one account deciding what
        // another account's id points at.
        const named = request.id === undefined ? undefined : await this.byId(await this.canonical(request.id));
        if (named && named.sha256 !== request.sha256) {
            throw conflict("That blob id already names other bytes");
        }

        const existing = named ?? (await this.byDigest(request.sha256));

        // The instance may already hold these bytes, and this is still a ticket rather than an answer.
        // Deduplication happens in `receiveUpload`, against the bytes themselves: a digest is a claim
        // about a file, and a claim is not possession of one. What is skipped here is the *quota* —
        // the object exists whether or not this container comes to point at it, so the second person
        // to attach the same slide deck is not charged for storing it a second time.
        const deduplicating = existing?.status === "ready";
        if (!deduplicating) {
            await this.assertWithinQuota(actor, request.size);
        }

        const storageKey = BlobStorage.key(request.sha256);
        const row = deduplicating
            ? existing!
            : existing
              ? // A pending row for the same digest: the previous attempt never finished, so its claim
                // is refreshed and its grace period restarts rather than a second row being created.
                await this.refreshPending(existing.id, request)
              : await this.insertPending(actor, request, storageKey);

        // The claim this ticket makes: which container asked, in which role. It is written now because
        // the PUT that carries the bytes names only the container and the role would otherwise be
        // lost — and because `receiveUpload` refuses bytes for a blob no ticket was issued for, which
        // is what stops one account's upload from being hijacked or destroyed by another (F1).
        //
        // Uncounted, always. A reference only starts counting once the bytes behind it are verified,
        // so a claim on a `ready` blob confers nothing until the uploader has proved they hold it.
        await this.db.transaction(async (tx) => {
            await this.addReference(tx, row.id, request.containerId, request.role, false);
            if (request.id !== undefined && request.id !== row.id) {
                await tx.insert(blobAliases).values({ id: request.id, blobId: row.id }).onConflictDoNothing();
            }
        });

        // A route on this origin, not a signature on the store's (ADR 0005). Nothing about the bucket
        // — not its address, not its credentials, not a URL good for one object — leaves this process.
        //
        // Under the name the caller asked by, when it asked by one: the PUT resolves it like every
        // other route, and a client that compares the two can tell an instance that honoured its name
        // from one too old to know the field (ADR 0227).
        return {
            blob: toDto(row),
            upload: {
                url: `/api/blobs/${request.id ?? row.id}/content`,
                method: "PUT",
                headers: { "content-type": request.contentType }
            }
        };
    }

    /**
     * Step two, and the last one: the bytes arrive here, on this origin, and are written through to
     * the store as they come (ADR 0005).
     *
     * The digest is computed **while streaming**, which is what makes this simpler than the presigned
     * arrangement it replaced rather than merely different: the platform is holding the bytes anyway,
     * so there is no separate read-back pass and no window in which an object exists unverified. If
     * the digest does not match what the ticket claimed, the object is deleted and the pending row
     * goes with it — a client cannot decide what another account's file contains, which was the whole
     * reason verification exists.
     */
    async receiveUpload(actor: Actor, named: string, containerId: string, body: Readable): Promise<Blob> {
        await this.acl.requireActor(actor, containerId, "edit");
        const blobId = await this.canonical(named);
        const found = await this.row(blobId);

        // The ticket. `requestUpload` wrote it, which means this container asked for these bytes and
        // this is the role it asked for them in. Bytes for a blob no ticket was issued for are refused
        // — otherwise knowing a blob id would be enough to attach somebody else's upload to a
        // container of one's own, or to destroy theirs by sending something else in its place.
        const claim = await this.claimOf(blobId, containerId);
        if (!claim) {
            throw notFound("No such blob");
        }

        // Uploading twice is not an error: a client that retried a request whose response it never saw
        // must not be told its upload failed. Neither is uploading a file the instance already holds.
        // Both land here, and both are answered the same way — by reading the bytes and comparing them
        // with the ones already stored.
        //
        // **Compared, not hashed.** The digest brought the caller to this object; it is not evidence
        // that they hold what is in it. Two files that share a SHA-256 are not a thing anybody has
        // produced, and the cost of assuming they never will is that the assumption is load-bearing:
        // it would be the whole of what stands between one account and another account's file. So the
        // bytes are read to the end and matched against the stored object, and the reference is
        // written only if they are the same file.
        //
        // **Unless the stored object is gone.** A row that says `ready` over a key the store no longer
        // has — a bucket emptied by hand, an object collected by mistake — used to make this a 500 for
        // every later upload of the same file, for ever: the bytes were compared against nothing and
        // nothing was ever written. The uploader holds the file, the digest is verified below while
        // it streams, and the row is already the right one, so the honest answer is to store what
        // they sent and say so in the log.
        //
        // **Under the plain key, as the file it is** (security review 2026-09-17, L6). A compacted row
        // names `<key>.zst` and says `zstd`, and this path used to write the uploaded bytes to that key
        // and leave the row saying so: every read then failed in the decompressor, and every later
        // upload of the file was refused as different from the object. What is written here is the
        // file, so the row is made to say that — the key its digest names, `identity`, no stored size
        // — and the sweep may compact it again later.
        //
        // And not at all, when the object compaction replaced is still there. Within its grace period
        // the original sits under the plain key, verified long ago, and pointing the row back at it is
        // both cheaper than an upload and safer: writing over it would put unverified bytes over the
        // only good copy, and a digest that then failed to match would delete it.
        const canonical = BlobStorage.key(found.sha256);
        const { row, stored } = await this.locateStored(blobId, found, canonical);
        if (row.status === "ready" && !stored) {
            this.log.warn(
                { blobId, sha256: row.sha256, storageKey: row.storageKey },
                "the stored object of a ready blob is missing; storing this upload in its place"
            );
        }
        if (row.status === "ready" && stored) {
            return this.acceptDuplicate(row, body, blobId, containerId, claim.role);
        }
        return this.storeUpload(row, body, blobId, containerId, claim.role, canonical);
    }

    /**
     * The stored object behind a `ready` row, pointing the row back at the plain key first when the
     * object it names is gone but the one compaction replaced is still there. `stored` is undefined
     * for a pending row, and for a ready one whose bytes are gone.
     */
    private async locateStored(
        blobId: string,
        found: BlobRow,
        canonical: string
    ): Promise<{ row: BlobRow; stored: Awaited<ReturnType<BlobStorage["head"]>> }> {
        let row = found;
        let stored = row.status === "ready" ? await this.storage.head(row.storageKey) : undefined;
        if (row.status === "ready" && !stored && row.storageKey !== canonical) {
            const original = await this.storage.head(canonical);
            if (original && original.size === row.size) {
                const [restored] = await this.db
                    .update(blobs)
                    .set({ ...asPlainObject(canonical), updatedAt: new Date() })
                    .where(and(eq(blobs.id, row.id), eq(blobs.storageKey, row.storageKey)))
                    .returning();
                if (restored) {
                    this.log.warn(
                        { blobId, lost: row.storageKey, storageKey: canonical },
                        "the stored object of a ready blob is missing; pointed it back at the original"
                    );
                    row = restored;
                    stored = original;
                }
            }
        }
        return { row, stored };
    }

    /**
     * An upload of bytes the instance already holds: compared with the stored object, refused when
     * they differ, and otherwise recorded as a counted reference without writing anything.
     */
    private async acceptDuplicate(
        row: BlobRow,
        body: Readable,
        blobId: string,
        containerId: string,
        role: string
    ): Promise<Blob> {
        const identical = await this.matchesStoredObject(row, body);
        if (!identical) {
            // Deliberately not destructive. The stored object belongs to whoever uploaded it and
            // is untouched; it is this upload that is refused.
            this.log.warn(
                { blobId, containerId, sha256: row.sha256 },
                "refused an upload whose bytes differ from the stored object of the same digest"
            );
            throw conflict("These bytes are not the file this digest already names");
        }
        const verified = await this.db.transaction(async (tx) => {
            await this.addReference(tx, row.id, containerId, role, true);
            await this.settleRefcount(tx, row.id);
            await this.touch(tx, containerId);
            return (await tx.select().from(blobs).where(eq(blobs.id, row.id)).limit(1))[0]!;
        });
        this.settle();
        // The container has new indexable text, and on this path that is the only signal there
        // will be: extraction ran for somebody else's container long ago, and its "reindex
        // everyone referencing this blob" pass is over.
        await this.jobs.enqueue("index", { containerId }, { key: containerId, delay: indexDelay });
        this.log.debug({ blobId, containerId }, "deduplicated an upload against the stored bytes");
        return toDto(verified);
    }

    /**
     * The bytes streamed through to the store under the plain key, hashed and counted as they pass,
     * and the row made `ready` only once the digest matches what the ticket claimed.
     */
    private async storeUpload(
        row: BlobRow,
        body: Readable,
        blobId: string,
        containerId: string,
        role: string,
        canonical: string
    ): Promise<Blob> {
        const { stream: digesting, hash, received } = digestingStream(body, row.size);

        try {
            await this.storage.write(canonical, digesting, row.contentType, row.size);
        } catch (error) {
            // A length that does not match the ticket lands here, as does a store that refused the
            // write. Either way nothing usable exists, and the pending row is left for the collector.
            this.log.warn(
                { err: error, blobId, received: received(), expected: row.size },
                "an upload could not be stored"
            );
            throw badRequest("The upload could not be stored");
        }

        const actual = hash.digest("hex");
        if (actual !== row.sha256) {
            // The bytes are not what was promised, so nothing that referenced this digest may keep
            // pointing at them: the object goes, and the pending row goes with its references. That a
            // second uploader of the same file has to start over is the right trade — the alternative
            // is serving them somebody else's content under their own file's address.
            await this.storage.delete(canonical).catch((error: unknown) => {
                this.log.warn({ err: error, blobId }, "could not delete the object of a mismatched upload");
            });
            await this.db.delete(blobs).where(and(eq(blobs.id, blobId), eq(blobs.status, "pending")));
            this.log.warn({ blobId, claimed: row.sha256, actual }, "rejected an upload whose digest did not match");
            throw badRequest("The uploaded bytes do not match the digest that was claimed");
        }

        const verified = await this.db.transaction(async (tx) => {
            await this.addReference(tx, blobId, containerId, role, true);
            await this.touch(tx, containerId);
            const [updated] = await tx
                .update(blobs)
                .set({
                    status: "ready",
                    // The count of what the platform actually received, rather than what it was told
                    // to expect. They agree — the store enforces the length — but the row should
                    // record the measurement, not the promise.
                    size: received(),
                    refcount: referenceCount(blobId),
                    // What was just written. For a pending row these are the values it already had;
                    // for a ready row whose object was lost they are the correction L6 is about.
                    ...asPlainObject(canonical),
                    updatedAt: new Date()
                })
                .where(eq(blobs.id, blobId))
                .returning();
            return updated!;
        });
        this.settle();

        await this.jobs.enqueue("extract", { blobId }, { key: blobId });
        this.log.info({ blobId, size: received(), containerId }, "stored and verified an upload");
        return toDto(verified);
    }

    async get(actor: Actor, blobId: string, containerId: string): Promise<Blob> {
        return toDto(await this.reachable(actor, await this.canonical(blobId), containerId, "view"));
    }

    /**
     * The container these bytes are an **export of**, when they are one and the caller may see it.
     *
     * This exists because of the round trip (§7.7, ADR 0025). A diagram put into a chat message leaves
     * as a picture, and the copy that comes back through the mirror is a file: the same bytes, so —
     * blobs being content-addressed — *the same blob*, now referenced a second time by the attachment.
     * The `export` reference written when the render finished is therefore still on it, and it is the
     * one durable statement of where that picture came from. A reader that asks can draw the diagram
     * itself rather than a flat copy of it, with nothing embedded in the message text to say so and no
     * link to this instance travelling to a recipient who has never heard of it.
     *
     * Two permission checks, not one. The first is the ordinary "may you read this blob through the
     * container you are holding"; the second is about the *source*, and it is the whole point — a
     * picture of somebody's private diagram may be readable by everyone in the room, and that says
     * nothing about who may read the diagram. Somebody who may not gets `null` and sees the picture,
     * which is exactly what was sent.
     */
    async exportedFrom(actor: Actor, named: string, containerId: string): Promise<{ containerId: string } | null> {
        const blobId = await this.canonical(named);
        await this.reachable(actor, blobId, containerId, "view");
        const rows = await this.db
            .select({ containerId: blobReferences.containerId })
            .from(blobReferences)
            .innerJoin(containers, eq(containers.id, blobReferences.containerId))
            .where(
                and(
                    eq(blobReferences.blobId, blobId),
                    eq(blobReferences.role, "export"),
                    eq(blobReferences.verified, true),
                    // **Not a container in the trash.** The guard below lets the owner read their trash,
                    // so a picture pasted into a chat draft — a `file` under the draft, deleted with it
                    // once the message is sent — traced back to that file, and the reader drew a
                    // deleted container: "This is not shared with you", under the message just sent.
                    isNull(containers.deletedAt),
                    // **Not the container that holds these bytes as its own.** A file asked for as its
                    // own type exports itself, which used to leave an `export` reference beside its
                    // `content` one; the picture it traces to is the picture it already is.
                    sql`not exists (
                        select 1 from ${blobReferences} own
                        where own.blob_id = ${blobReferences.blobId}
                          and own.container_id = ${blobReferences.containerId}
                          and own.role <> 'export'
                    )`
                )
            );

        for (const row of rows) {
            // The same guard as everywhere else (CLAUDE.md §4.2), with its refusal read as an answer
            // rather than an error: a blob the caller cannot trace is not a failure, it is an ordinary
            // picture. The loop is for the improbable case of one file being the export of two
            // containers — identical bytes — where the answer is whichever one they may look at.
            try {
                await this.acl.requireActor(actor, row.containerId, "view");
                return { containerId: row.containerId };
            } catch {
                continue;
            }
        }
        return null;
    }

    /**
     * Everything a container references, for a viewer that was given the container and not the blob.
     *
     * **Each blob once**, however many references reach it. `blob_reference` is unique on
     * `(blob, container, role)`, so one container legitimately holds the same bytes under two roles —
     * a chat channel's `content` and `outbound`, a file's `content` and `export` — and the join
     * returned the blob once per role. The role is not in the DTO, so those rows are indistinguishable
     * duplicates: an attachment drawn twice, and, for a reader keyed by blob id, a listing that
     * contradicts itself. The desktop copy is the one that could not survive it — it writes this
     * listing into a table keyed `(container, blob)` in one statement, and Postgres refuses a conflict
     * key that appears twice, which cost every blob row in the same batch.
     */
    async listForContainer(actor: Actor, containerId: string): Promise<Blob[]> {
        await this.acl.requireActor(actor, containerId, "view");
        const rows = await this.db
            .selectDistinct({ blob: blobs })
            .from(blobReferences)
            .innerJoin(blobs, eq(blobs.id, blobReferences.blobId))
            .where(
                and(
                    eq(blobReferences.containerId, containerId),
                    eq(blobReferences.verified, true),
                    eq(blobs.status, "ready")
                )
            )
            .orderBy(desc(blobs.createdAt));
        return rows.map((row) => toDto(row.blob));
    }

    /**
     * The same listing as {@link listForContainer}, for a whole page of containers at once (ADR 0103).
     *
     * The socket push needs it because the per-container form is the wrong shape at that scale, and
     * not for the reason a batched HTTP route exists. `listForContainer` calls `requireActor`, so a
     * page of a thousand containers is **a thousand permission walks and a thousand queries** — for a
     * question that is one walk and one query. The route next door batches the *wire* and pays the
     * per-item cost anyway, which is right for a caller making requests over a network and wrong for
     * one already inside this process.
     *
     * `filterReadable` is that one walk and is the same rule `requireActor(actor, id, "view")`
     * applies: a container the reader cannot see produces no entry, which is how absence works
     * everywhere else here. Users only — a service principal's reach is by container **type** (D9)
     * and has nothing to do with an ACL, and nothing pushes files to a service.
     *
     * A container with no files is absent rather than present and empty: the caller sends what it is
     * given, and an empty listing is a frame nobody needs.
     */
    async listForContainers(userId: string, containerIds: readonly string[]): Promise<Map<string, Blob[]>> {
        return this.listings(userId, containerIds, false);
    }

    /**
     * The same listings, with **an entry for every container the reader may see** — the empty list
     * included.
     *
     * The difference from {@link listForContainers} is what absence means, and the two callers need
     * opposite answers. The push sends a frame per listing, so a container that references nothing is
     * nothing to send. `GET /api/containers/blobs` is stored by the copy under each container's own
     * URL, and "this container has no files" is an answer worth keeping: without it the copy holds no
     * row for the nine thousand containers that reference nothing, and asks about them again on every
     * pass. So absence here means *not readable*, which is the rule every batched read follows.
     */
    async listEachContainer(userId: string, containerIds: readonly string[]): Promise<Map<string, Blob[]>> {
        return this.listings(userId, containerIds, true);
    }

    private async listings(
        userId: string,
        containerIds: readonly string[],
        includeEmpty: boolean
    ): Promise<Map<string, Blob[]>> {
        const listings = new Map<string, Blob[]>();
        if (containerIds.length === 0) {
            return listings;
        }
        const readable = await this.acl.filterReadable(userId, containerIds);
        if (readable.size === 0) {
            return listings;
        }
        if (includeEmpty) {
            for (const containerId of readable) {
                listings.set(containerId, []);
            }
        }
        // Distinct for the reason {@link listForContainer} is: two roles reaching one blob are one
        // entry in a listing that does not name roles.
        const rows = await this.db
            .selectDistinct({ containerId: blobReferences.containerId, blob: blobs })
            .from(blobReferences)
            .innerJoin(blobs, eq(blobs.id, blobReferences.blobId))
            .where(
                and(
                    inArray(blobReferences.containerId, [...readable]),
                    eq(blobReferences.verified, true),
                    eq(blobs.status, "ready")
                )
            )
            // Newest first, as `listForContainer` orders it: the two answer the same question and a
            // copy keyed by URL would otherwise hold a differently ordered version of the same list.
            .orderBy(desc(blobs.createdAt));

        for (const row of rows) {
            const held = listings.get(row.containerId);
            if (held) {
                held.push(toDto(row.blob));
            } else {
                listings.set(row.containerId, [toDto(row.blob)]);
            }
        }
        return listings;
    }

    /**
     * The bytes, as a stream this process reads from the store and writes to the response.
     *
     * Everything the response says about the content is decided here, from the row and from the
     * container the caller asked through — never read back from whatever the store happens to have
     * recorded. `range` is passed through so a media element can seek without this route learning how.
     */
    async openContent(
        actor: Actor,
        blobId: string,
        containerId: string,
        options: { download: boolean; range?: string; ifNoneMatch?: string; stored?: boolean }
    ): Promise<BlobContent> {
        const row = await this.reachable(actor, await this.canonical(blobId), containerId, "view");
        if (row.status !== "ready") {
            // Unverified bytes are not served at all, to anyone, for any reason.
            throw notFound("No such blob");
        }

        /*
         * **The same bytes are not sent twice.** A blob's bytes never change — the row is its digest —
         * so the digest is a validator nothing can invalidate, and a caller that already holds them
         * is told so in a few hundred bytes. Every avatar in a chat room was downloaded again on every
         * open of it before this, because the answer carried no validator to ask with.
         *
         * Asked **after** the guard above, not instead of it: a 304 says "yes, you may still have
         * these", which is a read like any other and is refused like any other.
         */
        // Weak, because the same bytes may go out brotli-encoded (`http/transport.ts`) and a strong tag
        // would promise they are byte-identical on the wire.
        const etag = `W/"${row.sha256}"`;
        if (options.ifNoneMatch && !options.range && matchesEtag(options.ifNoneMatch, etag)) {
            return { status: 304, etag };
        }

        // The name the file is saved under comes from the container the caller asked through, so the
        // same object downloaded from two containers arrives with each one's name. `safety` is not
        // consulted: §7.2 governs whether a client *previews* a file unasked, not whether a person who
        // has asked for it may have it.
        const [container] = await this.db
            .select({ title: containers.title })
            .from(containers)
            .where(eq(containers.id, containerId))
            .limit(1);

        // What the browser is allowed to *do* with these bytes, which is not the same question as what
        // they are. `contentType` is a string the uploader chose, and a response that repeats it back
        // as `text/html`, inline, from this origin, is a page on the platform's own origin written by
        // whoever uploaded the file — same-site with the refresh cookie, and therefore one fetch away
        // from a fresh access token. So anything outside the list of types a browser can be trusted to
        // render is served as bytes to save, not as a document to open.
        const renderable = renderableInline(row.contentType);
        const contentType = renderable ? row.contentType : "application/octet-stream";
        const download = options.download || !renderable;

        const common = {
            contentType,
            disposition: blobContentDisposition(container?.title, row.id, download),
            etag,
            fileLength: row.size
        };

        // The object as the bucket holds it, for a caller that keeps it compressed (the desktop copy's
        // file push). Never with a range: a window into a zstd frame is not a window into the file.
        if (options.stored && !options.range && row.encoding === "zstd") {
            const object = await this.storage.read(row.storageKey);
            return {
                ...common,
                body: object.body,
                status: 200,
                encoding: "zstd",
                ...(object.contentLength !== undefined && { contentLength: object.contentLength })
            };
        }

        const object = await this.openStored(row, options.range);
        return {
            ...common,
            body: object.body,
            status: object.contentRange ? 206 : 200,
            ...(object.contentLength !== undefined && { contentLength: object.contentLength }),
            ...(object.contentRange !== undefined && { contentRange: object.contentRange }),
            ...(options.stored && row.encoding === "identity" && row.compactedAt && { encoding: "identity" as const })
        };
    }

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
    private async openStored(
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

    /** The `safe`/`unsafe` override (§7.2). */
    async setSafety(actor: Actor, named: string, containerId: string, safety: BlobSafety): Promise<Blob> {
        const blobId = await this.canonical(named);
        await this.reachable(actor, blobId, containerId, "edit");
        // The flag travels with the bytes rather than with the reference: clearing it means "I have
        // looked at this file", and that is a statement about the file, not about one of its homes.
        const updated = await this.db.transaction(async (tx) => {
            const [row] = await tx
                .update(blobs)
                .set({ safety, updatedAt: new Date() })
                .where(eq(blobs.id, blobId))
                .returning();
            /*
             * **Every home of the file changed, because a listing carries the flag.**
             *
             * `safety` is on the `Blob` DTO, so it is inside every container's listing — and a listing
             * is only re-sent for a container whose row moved (ADR 0103). Updating the blob row alone
             * left each referencing container's `rev` where it was: the socket never re-announced the
             * listing, the desktop copy kept the flag as it was last pushed, and a file marked safe
             * online was blocked again offline, offering "Mark safe" a second time (ADR 0103).
             *
             * Every reference, not just the container the request came through, for the reason the
             * comment above gives: the flag is about the bytes, so every listing naming them is stale.
             */
            const homes = await tx
                .selectDistinct({ containerId: blobReferences.containerId })
                .from(blobReferences)
                .where(eq(blobReferences.blobId, blobId));
            for (const home of homes) {
                await this.touch(tx, home.containerId);
            }
            return row!;
        });
        this.settle();
        return toDto(updated);
    }

    /**
     * Stores bytes the platform itself produced — a render's output — and references them from a
     * container. No presigning, because there is no browser in this path.
     */
    async store(
        bytes: Uint8Array,
        contentType: string,
        options: { containerId: string; role: string; uploadedBy?: string | null; safety?: BlobSafety }
    ): Promise<Blob> {
        // No ACL check here on purpose: this is the platform storing its own output on behalf of a
        // request whose permission was answered when the work was queued. Everything a *caller* can
        // reach goes through the guarded methods above.
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        const storageKey = BlobStorage.key(sha256);
        const existing = await this.byDigest(sha256);

        await this.refuseDifferentBytes(existing, bytes, sha256);

        const written = await this.putUnlessStored(existing, storageKey, bytes, contentType);

        const stored = await this.db.transaction(async (tx) => {
            const [row] = await tx
                .insert(blobs)
                .values({
                    id: existing?.id ?? uuidv7(),
                    sha256,
                    size: bytes.byteLength,
                    contentType,
                    storageKey,
                    status: "ready",
                    safety: options.safety ?? "safe",
                    uploadedBy: options.uploadedBy ?? null,
                    ...encodingOf(written)
                })
                .onConflictDoUpdate({
                    target: blobs.sha256,
                    set: {
                        status: "ready",
                        size: bytes.byteLength,
                        contentType,
                        updatedAt: new Date(),
                        ...encodingOf(written)
                    }
                })
                .returning();
            // Verified outright: the platform produced these bytes and has just matched them against
            // whatever was already there. There is no ticket to promote.
            await this.addReference(tx, row!.id, options.containerId, options.role, true);
            const [counted] = await tx
                .update(blobs)
                .set({ refcount: referenceCount(row!.id) })
                .where(eq(blobs.id, row!.id))
                .returning();
            return counted!;
        });

        if (stored.extractionStatus === "pending") {
            await this.jobs.enqueue("extract", { blobId: stored.id }, { key: stored.id });
        }
        return toDto(stored);
    }

    /**
     * Throws `conflict` when `existing` is a ready row whose stored object is not `bytes`, though the
     * digest says it is; anything else passes.
     */
    private async refuseDifferentBytes(
        existing: BlobRow | undefined,
        bytes: Uint8Array,
        sha256: string
    ): Promise<void> {
        if (existing?.status === "ready") {
            // The same rule the upload path keeps, on the one path that never had a browser in it: a
            // matching digest is where the search stops, not where the trust begins. If the stored
            // object is not these bytes, this render is not going to be filed under it.
            if (!(await this.matchesStoredBytes(existing, bytes))) {
                this.log.error(
                    { blobId: existing.id, sha256 },
                    "a stored object differs from bytes of the same digest"
                );
                throw new AppError("conflict", "The stored object with this digest is a different file");
            }
        }
    }

    /**
     * Writes the object for `bytes` under `storageKey`, compressed when compaction is on — unless
     * `existing` is already a ready row for them, when nothing is written. Answers what was written.
     */
    private async putUnlessStored(
        existing: BlobRow | undefined,
        storageKey: string,
        bytes: Uint8Array,
        contentType: string
    ): Promise<{ encoding: StoredEncoding; bytes: Buffer } | undefined> {
        /*
         * Compressed here rather than left to the sweep (ADR 0005). This is the one write path that
         * already holds the whole file in memory, so there is nothing to buffer and no length to
         * discover — `encode` answers both questions before the object is written, and the row can
         * say what is in the bucket in the same breath as putting it there.
         *
         * `written` is undefined on the deduplication path above, where nothing is stored and the
         * existing row's encoding is the truth. Recomputing it from these bytes would be a fresh
         * opinion about an object this call did not write.
         *
         * Gated on the same flag as the sweep, because it is the same promise: an instance with it off
         * writes no compressed object anywhere, so a server of the previous version alongside this one
         * during a rollout cannot be handed one to serve.
         */
        const written =
            existing?.status === "ready"
                ? undefined
                : this.config.BLOB_COMPACTION_ENABLED
                  ? await encodeAsync(Buffer.from(bytes), contentType)
                  : { encoding: "identity" as const, bytes: Buffer.from(bytes) };
        if (written) {
            await this.storage.put(storageKey, written.bytes, contentType);
        }
        return written;
    }

    /** Drops a container's reference to a blob, decrementing the count the collector reads. */
    async dereference(named: string, containerId: string, role?: string): Promise<void> {
        const blobId = await this.canonical(named);
        await this.db.transaction(async (tx) => {
            const conditions = [eq(blobReferences.blobId, blobId), eq(blobReferences.containerId, containerId)];
            if (role !== undefined) {
                conditions.push(eq(blobReferences.role, role));
            }
            const removed = await tx
                .delete(blobReferences)
                .where(and(...conditions))
                .returning({ id: blobReferences.id });
            if (removed.length === 0) {
                return;
            }
            // Recomputed rather than decremented: an unverified claim is not counted in the first
            // place, so subtracting one for it would take the count below what the table says.
            await this.settleRefcount(tx, blobId);
            await this.touch(tx, containerId);
        });
        this.settle();
    }

    /**
     * Drops every reference a set of containers holds and settles the count on each blob that loses
     * one. What a **hard delete** of those containers has to do first (ADR 0123).
     *
     * The `tx` is not a convenience: `blob_reference.container_id` is `on delete cascade`, so deleting
     * a container row takes its reference rows with it — and `refcount` is a denormalisation this
     * class maintains in application code, which a cascade does not run. Delete the containers without
     * this and the count never falls, the collector never sees a candidate, and the objects are billed
     * forever with nothing left in the database that names their keys. Running it in the caller's
     * transaction is what makes "dereferenced" and "deleted" one fact rather than two.
     *
     * Returns how many blobs had their count settled, which is what the sweep logs.
     */
    async dereferenceContainers(tx: Queryable, containerIds: readonly string[]): Promise<number> {
        if (containerIds.length === 0) {
            return 0;
        }
        const removed = await tx
            .delete(blobReferences)
            .where(inArray(blobReferences.containerId, [...containerIds]))
            .returning({ blobId: blobReferences.blobId });
        const touched = new Set(removed.map((row) => row.blobId));
        for (const blobId of touched) {
            await this.settleRefcount(tx, blobId);
        }
        return touched.size;
    }

    /** Deletes objects nothing has referenced for longer than the grace period. Returns how many. */
    async collectOrphans(): Promise<number> {
        // `updatedAt` rather than `createdAt`: the clock starts when a blob *became* unreferenced, so a
        // file attached for a year and then detached still gets its full grace period, and so does an
        // upload that was requested and abandoned.
        const cutoff = new Date(Date.now() - this.config.BLOB_GC_GRACE_SECONDS * 1000);
        const candidates = await this.db
            .select({ id: blobs.id, storageKey: blobs.storageKey })
            .from(blobs)
            .where(and(eq(blobs.refcount, 0), lt(blobs.updatedAt, cutoff)))
            .limit(gcBatchSize);

        let collected = 0;
        for (const candidate of candidates) {
            // The object first: a row that outlives its object is a blob that 404s and gets swept next
            // time round, whereas an object that outlives its row is billed forever with nothing left
            // in the database that knows its key.
            try {
                await this.storage.delete(candidate.storageKey);
            } catch (error) {
                this.log.warn({ err: error, blobId: candidate.id }, "could not delete an orphaned object");
                continue;
            }

            // Re-checked in the delete itself, so a blob that was referenced between the scan and here
            // keeps its row. Its bytes are gone, which is why the grace period is a day and not a
            // minute — but a dangling row is recoverable and a dangling reference is not.
            const removed = await this.db
                .delete(blobs)
                .where(and(eq(blobs.id, candidate.id), eq(blobs.refcount, 0), lt(blobs.updatedAt, cutoff)))
                .returning({ id: blobs.id });
            if (removed.length === 0) {
                this.log.error({ blobId: candidate.id }, "an orphan was referenced while it was being collected");
                continue;
            }
            collected += 1;
        }

        if (collected > 0) {
            this.log.info({ collected }, "collected orphaned blobs");
        }
        collected += await this.collectSuperseded(cutoff);
        return collected;
    }

    /**
     * Deletes the objects compaction replaced, once their grace period is up (ADR 0005).
     *
     * Compaction repoints the row at a new key and leaves the old object where it is, precisely so
     * that a reader holding the old row reads the object that row describes. The old object then has
     * nothing pointing at it, and `superseded_key` is the note to come back for it. The same grace
     * period as an orphan, for the same reason: a request that read the row a moment before the
     * repoint is still in flight, and a day is longer than any of them.
     */
    private async collectSuperseded(cutoff: Date): Promise<number> {
        const debris = await this.db
            .select({ id: blobs.id, key: blobs.supersededKey })
            .from(blobs)
            .where(and(isNotNull(blobs.supersededKey), lt(blobs.updatedAt, cutoff)))
            .limit(gcBatchSize);

        let collected = 0;
        for (const row of debris) {
            try {
                await this.storage.delete(row.key!);
            } catch (error) {
                this.log.warn({ err: error, blobId: row.id }, "could not delete a superseded object");
                continue;
            }
            // Cleared whatever happens next: the object is gone, and a note that outlives it is a
            // delete this sweep would attempt for ever.
            await this.db.update(blobs).set({ supersededKey: null }).where(eq(blobs.id, row.id));
            collected += 1;
        }
        if (collected > 0) {
            this.log.info({ collected }, "collected objects that compaction replaced");
        }
        return collected;
    }

    /**
     * Stores what is already here more cheaply (ADR 0005). Returns how many blobs it compressed.
     *
     * **A sweep rather than the upload path**, for two reasons that both point the same way. An
     * upload is a stream whose compressed length nobody knows until it ends, and `BlobStorage.write`
     * needs a length up front or the SDK buffers the whole file in this process — the one thing that
     * path exists to avoid. And a production instance's storage is mostly what it uploaded *before*
     * any of this existed, which an upload-path change would never touch. A sweep answers both: it
     * has the whole object, so the length is known before the put, and it does not care when the
     * bytes arrived.
     *
     * Every blob is considered exactly once. `compacted_at` is stamped whether or not anything was
     * compressed, because "tried, not worth it" and "not tried yet" have to be different states —
     * otherwise every incompressible object on the instance is read and compressed again on every
     * sweep, to learn the same thing each time.
     *
     * **The row is repointed, never overwritten.** The compressed form goes to a new key and the old
     * object is left for {@link collectSuperseded}, so a reader that read the row a moment ago still
     * finds the object that row named. Overwriting in place would be correct only if the row and the
     * object could be changed together, and they are in different systems.
     */
    async compact(): Promise<number> {
        // Checked here and not only where the tick is scheduled, so that the flag means what it says
        // — this instance writes no compressed object — however this is reached.
        if (!this.config.BLOB_COMPACTION_ENABLED) {
            return 0;
        }
        const candidates = await this.db
            .select()
            .from(blobs)
            .where(and(eq(blobs.status, "ready"), isNull(blobs.compactedAt)))
            .limit(compactionBatchSize);

        let compressed = 0;
        let saved = 0;
        for (const row of candidates) {
            try {
                const after = await this.compactOne(row);
                if (after !== undefined) {
                    compressed += 1;
                    saved += row.size - after;
                }
            } catch (error) {
                // Nothing here is worth retrying with backoff: the blob keeps its bytes and its row,
                // and the stamp below means the sweep moves on rather than meeting it again next hour.
                this.log.warn({ err: error, blobId: row.id }, "could not compact a blob");
                await this.db
                    .update(blobs)
                    .set({ compactedAt: new Date() })
                    .where(eq(blobs.id, row.id))
                    .catch(() => undefined);
            }
        }
        if (compressed > 0) {
            // The only place the effect of this is visible without querying for it. Worth a line at
            // `info`: a sweep that is quietly deciding nothing is worth compressing looks exactly like
            // one that is not running, and the two want different things done about them.
            this.log.info({ compressed, considered: candidates.length, saved }, "compacted blobs");
        }
        return compressed;
    }

    /**
     * One blob's worth of {@link compact}.
     *
     * Answers the object's new size when it was replaced with a smaller one, and undefined when it
     * was left as it is — which is the ordinary outcome for most of an instance's bytes.
     */
    private async compactOne(row: BlobRow): Promise<number | undefined> {
        const stamped = { compactedAt: new Date(), updatedAt: new Date() };

        // Asked before the object is read, because reading it is the expensive part and the answer
        // for a JPEG is already known. Anything under the floor is left alone for the same reason.
        // Above the ceiling it is stamped and left, for the reason the floor is: the answer does not
        // change from one sweep to the next, and asking again would read the object again.
        if (
            row.encoding !== "identity" ||
            !worthAttempting(row.contentType) ||
            row.size < compactionFloor ||
            row.size > compactionCeiling
        ) {
            await this.db.update(blobs).set(stamped).where(eq(blobs.id, row.id));
            return undefined;
        }

        const plain = Buffer.from(await this.readAll(row));
        const written = await encodeAsync(plain, row.contentType);
        if (written.encoding === "identity" || !worthKeeping(plain.byteLength, written.bytes.byteLength)) {
            await this.db.update(blobs).set(stamped).where(eq(blobs.id, row.id));
            return undefined;
        }

        const key = `${row.storageKey}.zst`;
        await this.storage.put(key, written.bytes, row.contentType);
        const repointed = await this.db
            .update(blobs)
            .set({
                ...stamped,
                storageKey: key,
                encoding: written.encoding,
                storedSize: written.bytes.byteLength,
                supersededKey: row.storageKey
            })
            // Only if nothing else has moved this row in the meantime — a re-upload that repointed it,
            // or another compactor that got here first.
            .where(and(eq(blobs.id, row.id), eq(blobs.storageKey, row.storageKey), eq(blobs.encoding, "identity")))
            .returning({ id: blobs.id });
        if (repointed.length === 0) {
            /*
             * Losing the race usually means the object just written is debris, and it goes now rather
             * than being left in the bucket unnamed. **Unless the winner was another compactor**: the
             * key is derived from the row, so two compactors write the same key, and the one that
             * lost used to delete the object the winner had just made live — after which the row
             * named nothing and the collector took the original a day later (security review
             * 2026-09-17, M5). So the row is read again and the key is deleted only if it names it
             * neither as its object nor as the debris the collector is due to take.
             *
             * A re-read rather than an advisory lock around read, compress and repoint. The lock would
             * have to be held across two object-store round trips and a compression, on a pooled
             * connection, by a sweep that runs beside ordinary requests; and it would only exclude
             * compactors that take it, where the re-read also covers anything else that repoints the
             * row. It cannot race the other way either: the update above lost because the row had
             * already been changed and committed, so the winner's key is in the row this reads.
             */
            const [now] = await this.db
                .select({ storageKey: blobs.storageKey, supersededKey: blobs.supersededKey })
                .from(blobs)
                .where(eq(blobs.id, row.id))
                .limit(1);
            if (now?.storageKey !== key && now?.supersededKey !== key) {
                await this.storage.delete(key).catch(() => undefined);
            }
            return undefined;
        }

        this.log.debug(
            { blobId: row.id, from: plain.byteLength, to: written.bytes.byteLength, contentType: row.contentType },
            "compacted a blob"
        );
        return written.bytes.byteLength;
    }

    /**
     * Puts compacted blobs back the way they arrived (ADR 0005). Returns how many it restored.
     *
     * The stated way out. ADR 0005 says reversing this is a script rather than a migration because
     * the key is derivable from the digest; this is that script, so that the claim is something the
     * repository can run rather than something it asserts. It is what an operator reaches for when a
     * release has to go back to a version that cannot read `encoding` — after which every object is
     * once again exactly the bytes that were uploaded, under the key those bytes hash to.
     *
     * Two ways to restore one, and the cheap one is usual: **the object compaction replaced is still
     * in the bucket** until the collector's grace period is up, so within a day of compacting this is
     * a repoint and nothing more. After that the file is decompressed and written back.
     *
     * Either way the compressed object is left for {@link collectSuperseded} rather than deleted
     * here, for the reason it was left the first time round: a reader that read the row a moment ago
     * is holding the key this has just stopped using.
     */
    async uncompact(): Promise<number> {
        let restored = 0;
        for (;;) {
            const batch = await this.db
                .select()
                .from(blobs)
                .where(sql`${blobs.encoding} <> 'identity'`)
                .limit(compactionBatchSize);
            if (batch.length === 0) {
                return restored;
            }
            for (const row of batch) {
                try {
                    await this.uncompactOne(row);
                    restored += 1;
                } catch (error) {
                    this.log.error({ err: error, blobId: row.id }, "could not restore a compacted blob");
                    // Stamped so the loop above cannot meet it for ever; the row keeps its bytes.
                    await this.db
                        .update(blobs)
                        .set({ encoding: "identity", compactedAt: new Date() })
                        .where(eq(blobs.id, row.id));
                }
            }
        }
    }

    /** One blob's worth of {@link uncompact}. */
    private async uncompactOne(row: BlobRow): Promise<void> {
        const canonical = BlobStorage.key(row.sha256);
        const intact = row.supersededKey ? await this.storage.head(row.supersededKey) : undefined;

        if (!intact) {
            // The original is gone — collected once its grace period was up. The file is still
            // recoverable because the compressed object *is* the file, and the key it belongs under
            // is a pure function of the digest that has been verified all along.
            //
            // Streamed through the decompressor rather than read into memory: unlike compaction, the
            // length of what is written is known before it starts — it is `size` — so there is no
            // reason to hold the file, and a large one would otherwise cost this process all of it
            // (security review 2026-09-17, L7).
            const { body } = await this.openStored(row);
            try {
                await this.storage.write(canonical, body, row.contentType, row.size);
            } finally {
                body.destroy();
            }
        }

        await this.db
            .update(blobs)
            .set({
                storageKey: intact ? row.supersededKey! : canonical,
                encoding: "identity",
                storedSize: null,
                // The compressed object becomes the debris, and goes the same way the original did.
                supersededKey: row.storageKey,
                // Left stamped: this was considered, and the point of restoring it is that it should
                // stay restored rather than be compacted again by the next sweep.
                compactedAt: new Date(),
                updatedAt: new Date()
            })
            .where(eq(blobs.id, row.id));
        this.log.debug({ blobId: row.id, reused: Boolean(intact) }, "restored a compacted blob");
    }

    /** The §5 text projection of a blob's bytes, for the search index. Empty until extraction runs. */
    async text(blobId: string): Promise<string> {
        const row = await this.byId(await this.canonical(blobId));
        return row?.extractedText ?? "";
    }

    // --- internals ---------------------------------------------------------------------------------

    /**
     * The guard for everything a caller may name a blob in. Two questions, in this order: may the
     * actor read the container they named, and does that container actually hold this blob. Both
     * failures answer 404 — a blob id must not be probeable from a container that does not reference
     * it, any more than a container id is probeable by someone with no grant on it.
     */
    private async reachable(
        actor: Actor,
        blobId: string,
        containerId: string,
        level: "view" | "edit"
    ): Promise<BlobRow> {
        await this.acl.requireActor(actor, containerId, level);
        const [row] = await this.db
            .selectDistinct({ blob: blobs })
            .from(blobs)
            .innerJoin(blobReferences, eq(blobReferences.blobId, blobs.id))
            .where(
                and(
                    eq(blobs.id, blobId),
                    eq(blobReferences.containerId, containerId),
                    // The claim an upload ticket wrote is not yet a reference. Without this the ticket
                    // itself would be the disclosure it exists to prevent.
                    eq(blobReferences.verified, true)
                )
            )
            .limit(1);
        if (!row) {
            throw notFound("No such blob");
        }
        return row.blob;
    }

    /** {@link matchesStoredObject} for bytes the platform already holds in memory. */
    private async matchesStoredBytes(row: BlobRow, bytes: Uint8Array): Promise<boolean> {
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

    /** The ticket `requestUpload` wrote for this container, verified or not. */
    private async claimOf(blobId: string, containerId: string): Promise<{ role: string } | undefined> {
        const [row] = await this.db
            .select({ role: blobReferences.role })
            .from(blobReferences)
            .where(and(eq(blobReferences.blobId, blobId), eq(blobReferences.containerId, containerId)))
            .limit(1);
        return row;
    }

    /**
     * Whether an incoming upload is, byte for byte, the object already stored under this digest.
     *
     * Read in lockstep rather than buffered: the two streams are consumed together and the comparison
     * stops at the first byte that differs, so a mismatched upload is refused without either file
     * being held in memory. The stored object also bounds how much of the incoming one is read — once
     * it ends, one more chunk decides whether the uploader was sending more than they claimed.
     */
    private async matchesStoredObject(row: BlobRow, body: Readable): Promise<boolean> {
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
            return await identicalStreams(body, stored.body);
        } finally {
            stored.body.destroy();
            body.destroy();
        }
    }

    /**
     * The id of the row a name refers to: itself, or the blob it is an alias of (ADR 0227).
     *
     * Asked at every public door that takes a blob id from outside, and nowhere inside them — past
     * the door the id is the row's, so a query below never has to know aliases exist.
     */
    private async canonical(blobId: string): Promise<string> {
        const [alias] = await this.db
            .select({ blobId: blobAliases.blobId })
            .from(blobAliases)
            .where(eq(blobAliases.id, blobId))
            .limit(1);
        return alias?.blobId ?? blobId;
    }

    private async byId(blobId: string): Promise<BlobRow | undefined> {
        const [row] = await this.db.select().from(blobs).where(eq(blobs.id, blobId)).limit(1);
        return row;
    }

    private async row(blobId: string): Promise<BlobRow> {
        const row = await this.byId(blobId);
        if (!row) {
            throw notFound("No such blob");
        }
        return row;
    }

    private async byDigest(sha256: string): Promise<BlobRow | undefined> {
        const [row] = await this.db.select().from(blobs).where(eq(blobs.sha256, sha256)).limit(1);
        return row;
    }

    private async insertPending(actor: Actor, request: CreateUploadRequest, storageKey: string): Promise<BlobRow> {
        const [row] = await this.db
            .insert(blobs)
            .values({
                // The caller's name when it gave one (ADR 0227) — checked free in `requestUpload`.
                id: request.id ?? uuidv7(),
                sha256: request.sha256,
                size: request.size,
                contentType: request.contentType,
                storageKey,
                status: "pending",
                safety: request.safety,
                // A plugin service is not a person and `uploaded_by` is a user id; the container it
                // attached the bytes to is what records where they came from.
                uploadedBy: typeof actor === "string" ? actor : null
            })
            // Two people uploading the same new file at the same moment: one insert wins, both get a
            // ticket for the same object, and whichever completes first verifies it for both.
            .onConflictDoNothing({ target: blobs.sha256 })
            .returning();
        return row ?? (await this.row((await this.byDigest(request.sha256))!.id));
    }

    private async refreshPending(blobId: string, request: CreateUploadRequest): Promise<BlobRow> {
        const [row] = await this.db
            .update(blobs)
            .set({
                size: request.size,
                contentType: request.contentType,
                safety: request.safety,
                updatedAt: new Date()
            })
            .where(and(eq(blobs.id, blobId), eq(blobs.status, "pending")))
            .returning();
        return row ?? (await this.row(blobId));
    }

    /**
     * Writes the reference, or promotes one that is already there.
     *
     * `verified` is the whole of the difference between a ticket and a file: a claim written when the
     * upload was requested is `false`, and only the two paths in {@link receiveUpload} that have
     * actually seen the bytes promote it. A verified reference is never demoted — `or` rather than an
     * assignment — so a retried upload cannot take a container's own file away from it.
     *
     * The refcount is not touched here. It is recomputed from the rows by {@link settleRefcount},
     * which is the only arithmetic that cannot drift out of step with what the table says.
     */
    private async addReference(
        tx: Queryable,
        blobId: string,
        containerId: string,
        role: string,
        verified: boolean
    ): Promise<void> {
        await tx
            .insert(blobReferences)
            .values({ id: uuidv7(), blobId, containerId, role, verified })
            .onConflictDoUpdate({
                target: [blobReferences.blobId, blobReferences.containerId, blobReferences.role],
                set: { verified: sql`${blobReferences.verified} or ${verified}` }
            });
    }

    /**
     * Says on the clock that this container changed, because its files did (ADR 0103).
     *
     * **Nothing else said it.** `blob_reference` has no revision and the container row is not written
     * when one is added or removed, so attaching a file to a container was a change no feed reported
     * and no reader could learn about: every other client went on showing the listing it had until
     * something unrelated happened to that container. Invisible while a listing was fetched on demand
     * and fatal once it is pushed, because a push only ever fires for a row that moved.
     *
     * A bare `update`. The `container_rev` trigger sets both `rev` and `updated_at` — see the
     * migration on why those are one statement — so this is the whole of it, and it goes in the
     * caller's transaction so that "the file is attached" and "the container changed" are one fact.
     *
     * The container's modification time therefore moves when somebody attaches a file to it, which is
     * the honest answer: a mail with an attachment added is a mail that is not what it was.
     */
    private async touch(tx: Queryable, containerId: string): Promise<void> {
        const [row] = await tx
            .update(containers)
            .set({ updatedAt: new Date() })
            .where(eq(containers.id, containerId))
            .returning({ parentId: containers.parentId });
        if (row) {
            this.changed.push({ containerId, parentId: row.parentId, change: "updated" });
        }
    }

    /**
     * Changes made inside a transaction that has not committed yet.
     *
     * Announced **after** it does, by {@link settle}, and not before: a listener that asked the server
     * for the container it had just been told about would be answered from outside the transaction,
     * and would read the row as it was. It is the same reason nothing else in this codebase announces
     * from inside a `db.transaction`.
     */
    private readonly changed: ContainerChangeEvent[] = [];

    /**
     * Where the announcements go. The app points it at `ContainerService.announce`, so a file being
     * attached reaches the sidebar, the search index and the container push through exactly the same
     * fan-out a rename does — rather than through a second one that would have to be kept in step.
     */
    attachChanged(announce: (event: ContainerChangeEvent) => void): void {
        this.announceChange = announce;
    }

    private announceChange: ((event: ContainerChangeEvent) => void) | undefined;

    /** Drains what a committed transaction queued. Safe to call when nothing did. */
    private settle(): void {
        for (const event of this.changed.splice(0)) {
            this.announceChange?.(event);
        }
    }

    /** Makes `refcount` say what the reference table says. Counts verified references and no others. */
    private async settleRefcount(tx: Queryable, blobId: string): Promise<void> {
        await tx
            .update(blobs)
            .set({ refcount: referenceCount(blobId), updatedAt: new Date() })
            .where(eq(blobs.id, blobId));
    }

    /**
     * The per-user storage budget (`USER_QUOTA_BYTES`, off by default). Counted over the bytes an
     * account has actually caused to be stored — ready blobs it uploaded that something still
     * references — so deduplicating onto an existing object costs nobody anything, and a file whose
     * last reference went away stops being charged before the collector gets to it.
     *
     * Answered 413 rather than 400: the request is well-formed and would be accepted from an account
     * with room, which is precisely what "payload too large" means and what a client needs to tell
     * apart from "this file is malformed".
     */
    private async assertWithinQuota(actor: Actor, size: number): Promise<void> {
        if (this.config.USER_QUOTA_BYTES <= 0 || typeof actor !== "string") {
            return;
        }
        const [row] = await this.db
            .select({ used: sql<string>`coalesce(sum(${blobs.size}), 0)` })
            .from(blobs)
            .where(and(eq(blobs.uploadedBy, actor), eq(blobs.status, "ready"), sql`${blobs.refcount} > 0`));

        const used = Number(row?.used ?? 0);
        if (used + size > this.config.USER_QUOTA_BYTES) {
            throw new AppError("payload_too_large", "This upload would exceed your storage quota", {
                context: { used, size, quota: this.config.USER_QUOTA_BYTES }
            });
        }
    }

    /**
     * The whole object in memory, for an extractor that needs random access to it. Assembled into a
     * plain `Uint8Array` rather than a `Buffer`: pdfjs refuses a Buffer outright, because a Node view
     * over a pooled allocation is exactly the shape that has historically been transferred to a worker
     * and taken the rest of the pool with it.
     */
    private async readAll(row: BlobRow): Promise<Uint8Array> {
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

    /**
     * The `extract` job. Nothing in here throws: a PDF the platform cannot parse is a search result
     * that is a little poorer, not work to retry three times with backoff, and the status column is
     * where that outcome belongs.
     */
    private async runExtraction(blobId: string): Promise<void> {
        try {
            const row = await this.byId(blobId);
            if (!row || row.status !== "ready" || row.extractionStatus !== "pending") {
                return;
            }
            if (row.size > this.config.EXTRACT_MAX_BYTES) {
                this.log.debug({ blobId, size: row.size }, "blob too large to extract text from");
                await this.finishExtraction(blobId, "unsupported", null);
                await this.reindexReferencing(blobId);
                return;
            }

            const bytes = await this.readAll(row);
            const result = await extractText(bytes, row.contentType, {
                ocrCommand: this.config.OCR_COMMAND,
                log: this.log
            });
            await this.finishExtraction(blobId, result.status, result.text);
            await this.reindexReferencing(blobId);
        } catch (error) {
            this.log.error({ err: error, blobId }, "text extraction failed");
            await this.finishExtraction(blobId, "failed", null).catch((failure: unknown) => {
                this.log.error({ err: failure, blobId }, "could not record a failed extraction");
            });
        }
    }

    /**
     * Reindexes every container holding these bytes, whatever the extraction concluded.
     *
     * Not only on success, which is the mistake that is easy to make here: the text lives on the blob
     * but is *found* through the containers referencing it, and a container whose file turned out to
     * be a PNG with no OCR configured still has to be findable by its name. Indexing only the ones
     * that produced text would leave every unsupported file invisible to search.
     *
     * Keyed and delayed like every other index job, so ten attachments landing at once still cost one
     * pass per container.
     */
    private async reindexReferencing(blobId: string): Promise<void> {
        const referencing = await this.db
            .selectDistinct({ containerId: blobReferences.containerId })
            .from(blobReferences)
            .where(eq(blobReferences.blobId, blobId));
        for (const { containerId } of referencing) {
            await this.jobs.enqueue("index", { containerId }, { key: containerId, delay: indexDelay });
        }
    }

    private async finishExtraction(
        blobId: string,
        status: "ready" | "unsupported" | "failed",
        text: string | null
    ): Promise<void> {
        await this.db
            .update(blobs)
            .set({ extractionStatus: status, extractedText: text, updatedAt: new Date() })
            .where(eq(blobs.id, blobId));
    }
}

/** What `openContent` answers: the bytes with what the response says about them, or a 304. */
export type BlobContent =
    | {
          body: Readable;
          contentType: string;
          disposition: string;
          status: 200 | 206;
          etag: string;
          contentLength?: number;
          contentRange?: string;
          /** The file's own length, whatever `body` carries. */
          fileLength: number;
          /**
           * Set only when `stored` was asked: `zstd` when `body` is the compressed object as it is
           * in the bucket, `identity` when it is the file and the sweep has already decided it
           * stays that way. Absent means the file, undecided. See `SyncBlobFetch.encodings`.
           */
          encoding?: StoredEncoding;
      }
    | { status: 304; etag: string };

/**
 * `body` piped through a counter and a SHA-256. The stream fails once more than `limit` bytes have
 * passed; `hash` digests exactly what was passed on, and `received()` is how many bytes that was.
 */
function digestingStream(body: Readable, limit: number): { stream: Transform; hash: Hash; received: () => number } {
    const hash = createHash("sha256");
    let received = 0;
    const stream = body.pipe(
        new Transform({
            transform(chunk: Buffer, _encoding, callback) {
                received += chunk.length;
                if (received > limit) {
                    // The route cannot enforce a body limit here: a content-type parser that hands
                    // over the raw stream is one Fastify never reads, so its own limit never runs.
                    // This is where the promise made when the ticket was issued is kept, and it is
                    // kept while the bytes are in flight rather than after they have all arrived.
                    callback(new Error(`upload exceeded the ${limit} bytes it declared`));
                    return;
                }
                hash.update(chunk);
                callback(null, chunk);
            }
        })
    );
    return { stream, hash, received: () => received };
}

/**
 * RFC 6266, with an ASCII fallback so a non-ASCII file name survives a client that ignores the
 * extended form. Written here rather than taken from a dependency because it is six lines and the
 * header is one this service is the only producer of.
 */
/**
 * The content types a blob may be served as, inline, for the browser to render.
 *
 * An allowlist rather than a denylist, because the failure mode of missing an entry is a file that
 * downloads instead of previewing, and the failure mode of missing one the other way is script
 * execution on the platform's origin.
 *
 * `image/svg+xml` is on it because an SVG is how avatars and diagrams are drawn, and an `<img>` never
 * executes one. A direct navigation to it would, which is what the `sandbox` policy on every blob
 * response is for — see `blobs/routes.ts`.
 */
const inlineRenderable = new Set([
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "image/avif",
    "image/bmp",
    "image/x-icon",
    "image/svg+xml",
    "video/mp4",
    "video/webm",
    "video/ogg",
    "video/quicktime",
    "audio/mpeg",
    "audio/mp4",
    "audio/ogg",
    "audio/wav",
    "audio/webm",
    "audio/flac",
    "application/pdf",
    "text/plain"
]);

function renderableInline(contentType: string): boolean {
    return inlineRenderable.has(contentType.split(";")[0]!.trim().toLowerCase());
}

/**
 * How long an `index` job waits before it runs. The delay is the debounce (ADR 0006), and it matches
 * `SearchService`'s own so that a container being written to and given a file at the same moment is
 * still indexed once.
 */
const indexDelay = 500;

/** How often the repeating sweep is enqueued. Hourly: the grace period is measured in days. */
const gcSweepIntervalMs = 60 * 60 * 1000;

/** How many orphans one sweep deletes. The next sweep takes the rest; nothing here is urgent. */
const gcBatchSize = 500;

/**
 * How often compaction is enqueued, and how many blobs one sweep considers (ADR 0005).
 *
 * Five minutes and two hundred, which is a deliberate pace rather than a cautious one. Every blob on
 * the instance passes through this once, so a fresh deployment has its whole history to work through
 * — at this rate about 57,000 a day, which clears the development instance's corpus in minutes and a
 * large one over a weekend. A sweep reads and compresses the objects it takes, so the batch is sized
 * to be well under a minute of one core rather than to be quick.
 *
 * Once an instance has caught up both numbers stop mattering: the partial index the sweep reads is
 * empty, and the query that finds nothing is the whole cost.
 */
const compactionSweepIntervalMs = 5 * 60 * 1000;

/** @see compactionSweepIntervalMs */
const compactionBatchSize = 200;

/**
 * The size below which compaction does not read the object at all.
 *
 * Larger than `@note/compression`'s own floor, and for a different reason: that one is about whether
 * the bytes are worth compressing, this one is about whether the round trip to the object store is
 * worth making. Under four kilobytes the read costs more than the saving is worth, and the row's own
 * overhead dwarfs both.
 */
const compactionFloor = 4096;

/**
 * The largest file compaction will read (security review 2026-09-17, L7).
 *
 * Compaction holds the file in memory and its compressed form beside it, because `BlobStorage.put`
 * needs a length and the compressed length is not known until the compression has finished. That is
 * bounded only by the upload limit otherwise — 256 MiB, twice, on a pod with 2 GiB. 64 MiB is the
 * same ceiling text extraction already keeps (`EXTRACT_MAX_BYTES`, which reads the whole file for the
 * same reason), and above it the saving is not worth a process being killed for: a file that large is
 * almost always a video or an archive, which the content-type policy declines anyway.
 */
const compactionCeiling = 64 * 1024 * 1024;

/**
 * The refcount recomputed from the reference rows. Used only where a blob's status changes, never in
 * the collector's scan — that is the whole reason the column exists (ADR 0005).
 */
/**
 * Compares two streams byte for byte, to the end of both.
 *
 * Written out rather than delegated to a digest, because a digest is exactly what this exists not to
 * trust. It holds one chunk from each side and advances by the shorter of the two, so neither file is
 * ever fully in memory and a difference at byte zero costs one chunk of each.
 */
async function identicalStreams(left: Readable, right: Readable): Promise<boolean> {
    const a = left[Symbol.asyncIterator]();
    const b = right[Symbol.asyncIterator]();
    let bufA = Buffer.alloc(0);
    let bufB = Buffer.alloc(0);

    for (;;) {
        while (bufA.length === 0) {
            const next = await a.next();
            if (next.done) {
                break;
            }
            bufA = Buffer.from(next.value as Uint8Array);
        }
        while (bufB.length === 0) {
            const next = await b.next();
            if (next.done) {
                break;
            }
            bufB = Buffer.from(next.value as Uint8Array);
        }
        if (bufA.length === 0 || bufB.length === 0) {
            // One of them is exhausted. Identical only if the other is too — a file that is a prefix
            // of another file is not that file.
            return bufA.length === 0 && bufB.length === 0;
        }
        const step = Math.min(bufA.length, bufB.length);
        if (!bufA.subarray(0, step).equals(bufB.subarray(0, step))) {
            return false;
        }
        bufA = bufA.subarray(step);
        bufB = bufB.subarray(step);
    }
}

function referenceCount(blobId: string) {
    return sql<number>`(select count(*)::int from ${blobReferences}
        where ${blobReferences.blobId} = ${blobId} and ${blobReferences.verified})`;
}

/**
 * What this blob's object weighs in the bucket, which is `size` until compaction has been past.
 *
 * `stored_size` is null on every row that has never been compacted and on every row compaction
 * looked at and left alone, so "null means the same as `size`" is the rule rather than a fallback.
 */
export function storedBytes(row: BlobRow): number {
    return row.storedSize ?? row.size;
}

/**
 * The encoding columns for a row whose object has just been written, or nothing at all.
 *
 * Nothing at all is the important half: on a path that stored no object — a deduplicated render —
 * these columns describe an object this call did not write, and the existing row is the only thing
 * that knows the truth about it.
 */
function encodingOf(
    written: { encoding: StoredEncoding; bytes: Buffer } | undefined
): { encoding: StoredEncoding; storedSize: number; compactedAt: Date } | Record<string, never> {
    if (!written) {
        return {};
    }
    // Stamped as compacted on the way past: this path has already made the decision the sweep
    // exists to make, and leaving it null would have the sweep read the object back to repeat it.
    return { encoding: written.encoding, storedSize: written.bytes.byteLength, compactedAt: new Date() };
}

/**
 * The encoding columns for a row whose object is the plain file under `key`.
 *
 * `compacted_at` goes back to null because the object it described is not the one there now, and
 * `superseded_key` is cleared only if it names `key`: the collector would otherwise delete the object
 * this row has just been pointed at, and any other debris it names is still debris.
 */
function asPlainObject(key: string) {
    return {
        storageKey: key,
        encoding: "identity" as const,
        storedSize: null,
        compactedAt: null,
        supersededKey: sql<string | null>`nullif(${blobs.supersededKey}, ${key})`
    };
}

/** A blob row as the wire's `Blob`. */
export function toDto(row: BlobRow): Blob {
    return {
        id: row.id,
        sha256: row.sha256,
        size: row.size,
        contentType: row.contentType,
        status: row.status,
        safety: row.safety,
        extractionStatus: row.extractionStatus,
        createdAt: row.createdAt.toISOString()
    };
}
