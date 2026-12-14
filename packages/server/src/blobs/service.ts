import { encodeAsync, worthAttempting, worthKeeping, type StoredEncoding } from "@note/compression";
import { matchesEtag } from "../http/etag.js";
import type { Blob, BlobSafety, CreateUploadRequest, UploadTicket } from "@note/protocol";
import { blobContentDisposition } from "@note/protocol";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import type { Readable } from "node:stream";
import { uuidv7 } from "uuidv7";
import type { Actor } from "../auth/principal.js";
import type { Config } from "../config.js";
import type { AclService } from "../containers/acl.js";
import type { ContainerChangeEvent } from "../containers/service.js";
import type { Database, Queryable } from "../db/index.js";
import { blobReferences, blobs, containers, type BlobRow } from "../db/schema.js";
import { AppError, notFound } from "../http/errors.js";
import type { Jobs } from "../jobs/queue.js";
import type { Logger } from "../logger.js";
import { OrphanCollector } from "./collector.js";
import { BlobExtraction } from "./extraction.js";
import { BlobLedger, referenceCount, toDto } from "./ledger.js";
import { readersOfBlob } from "./readers.js";
import { BlobStorage } from "./storage.js";
import { StoredObjects } from "./stored-object.js";
import { BlobUploads } from "./uploads.js";

/**
 * Blobs: content-addressed bytes in object storage, reference-counted by the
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
    private readonly ledger: BlobLedger;
    private readonly objects: StoredObjects;
    private readonly uploads: BlobUploads;
    private readonly collector: OrphanCollector;
    private readonly extraction: BlobExtraction;

    constructor(
        private readonly db: Database,
        private readonly storage: BlobStorage,
        private readonly acl: AclService,
        private readonly jobs: Jobs,
        private readonly config: Config,
        private readonly log: Logger
    ) {
        this.ledger = new BlobLedger(db);
        this.objects = new StoredObjects(storage, log);
        this.uploads = new BlobUploads(db, storage, acl, jobs, config, log, this.ledger, this.objects);
        this.collector = new OrphanCollector(db, storage, config, log);
        this.extraction = new BlobExtraction(db, jobs, config, log, this.ledger, this.objects);
    }

    /** Registers the background handlers this service owns (text extraction, orphan collection). */
    start(): void {
        this.jobs.register("extract", ({ blobId }) => this.extraction.runExtraction(blobId));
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

    /** Step one of an upload: quota and size checks, and where to send the bytes (see `BlobUploads`). */
    async requestUpload(actor: Actor, request: CreateUploadRequest): Promise<UploadTicket> {
        return this.uploads.requestUpload(actor, request);
    }

    /**
     * Step two, and the last one: the bytes arrive on this origin, are hashed while they stream, and
     * become a verified reference only once they are the file the ticket claimed (see `BlobUploads`).
     */
    async receiveUpload(actor: Actor, named: string, containerId: string, body: Readable): Promise<Blob> {
        return this.uploads.receiveUpload(actor, named, containerId, body);
    }

    async get(actor: Actor, blobId: string, containerId: string): Promise<Blob> {
        return toDto(await this.reachable(actor, await this.ledger.canonical(blobId), containerId, "view"));
    }

    /**
     * The container these bytes are an **export of**, when they are one and the caller may see it.
     *
     * This exists because of the round trip (ADR 0025). A diagram put into a chat message leaves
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
        const blobId = await this.ledger.canonical(named);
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
     * everywhere else here. Users only — a service principal's reach is by container **type**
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
        const described = await this.describeContent(actor, blobId, containerId, options);
        if (!("row" in described)) {
            return described;
        }
        const { row, common } = described;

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

        const object = await this.objects.openStored(row, options.range);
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
     * What a `GET` of the content would say about the file, from the row alone: the answer to a `HEAD`
     * (security review 2026-12-14, L20). The object is never opened — Fastify's own HEAD route ran the
     * GET handler and drained the whole stream to throw it away, so a HEAD cost the bytes of a GET.
     * No range: a server may answer a `HEAD` with the whole file's headers.
     */
    async headContent(
        actor: Actor,
        blobId: string,
        containerId: string,
        options: { download: boolean; ifNoneMatch?: string }
    ): Promise<BlobContentHead> {
        const described = await this.describeContent(actor, blobId, containerId, options);
        if (!("row" in described)) {
            return described;
        }
        return { ...described.common, status: 200, contentLength: described.row.size };
    }

    /**
     * The guard, the validator and the headers every answer about a blob's content shares, or the 304
     * when the caller already holds the bytes. Throws `notFound` for a blob the caller cannot reach or
     * whose bytes are not verified.
     */
    private async describeContent(
        actor: Actor,
        blobId: string,
        containerId: string,
        options: { download: boolean; range?: string; ifNoneMatch?: string }
    ): Promise<{ row: BlobRow; common: BlobContentHeaders } | { status: 304; etag: string }> {
        const row = await this.reachable(actor, await this.ledger.canonical(blobId), containerId, "view");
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
        // consulted: it governs whether a client *previews* a file unasked, not whether a person who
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
            disposition: blobContentDisposition(container?.title, row.id, download, row.contentType),
            etag,
            fileLength: row.size
        };
        return { row, common };
    }

    /** The `safe`/`unsafe` override. */
    async setSafety(actor: Actor, named: string, containerId: string, safety: BlobSafety): Promise<Blob> {
        const blobId = await this.ledger.canonical(named);
        await this.reachable(actor, blobId, containerId, "edit");
        // The flag travels with the bytes rather than with the reference: clearing it means "I have
        // looked at this file", and that is a statement about the file, not about one of its homes.
        const updated = await this.ledger.transaction(async (tx) => {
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
                await this.ledger.touch(tx, home.containerId);
            }
            return row!;
        });
        return toDto(updated);
    }

    /**
     * Which of these people may read the file through some container that holds it, asked of the
     * guard — who may be told its safety flag changed (2026-12-14). See {@link readersOfBlob}.
     */
    async readersAmong(blobId: string, userIds: readonly string[]): Promise<Set<string>> {
        return readersOfBlob(this.db, this.acl, this.log, blobId, userIds);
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
        const existing = await this.ledger.byDigest(sha256);

        await this.refuseDifferentBytes(existing, bytes, sha256);

        const written = await this.putUnlessStored(existing, storageKey, bytes, contentType);

        const stored = await this.ledger.transaction(async (tx) => {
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
                    // Not `contentType` (security review 2026-12-14, L19): the row is every holder's
                    // file, and the type it is served as is the one it was first stored with.
                    set: {
                        status: "ready",
                        size: bytes.byteLength,
                        updatedAt: new Date(),
                        ...encodingOf(written)
                    }
                })
                .returning();
            // Verified outright: the platform produced these bytes and has just matched them against
            // whatever was already there. There is no ticket to promote.
            await this.ledger.addReference(tx, row!.id, options.containerId, options.role, true);
            // The container now lists one more file, so it is a container that changed (ADR 0103), as
            // on every other path that adds a reference: without it the rev stays put, and neither a
            // socket nor the change feed ever tells a reader that the export is there.
            await this.ledger.touch(tx, options.containerId);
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
            if (!(await this.objects.matchesStoredBytes(existing, bytes))) {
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
        const blobId = await this.ledger.canonical(named);
        await this.ledger.transaction(async (tx) => {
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
            await this.ledger.settleRefcount(tx, blobId);
            await this.ledger.touch(tx, containerId);
        });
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
            await this.ledger.settleRefcount(tx, blobId);
        }
        return touched.size;
    }

    /** Deletes objects nothing has referenced for longer than the grace period. Returns how many. */
    async collectOrphans(): Promise<number> {
        return this.collector.collectOrphans();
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
     * object is left for `collectSuperseded` (collector.ts), so a reader that read the row a moment ago still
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
                    .catch((stampError: unknown) => {
                        // The sweep goes on; unstamped, this blob is simply tried again next time.
                        this.log.warn({ err: stampError, blobId: row.id }, "could not mark a blob as tried");
                    });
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

        const plain = Buffer.from(await this.objects.readAll(row));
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
                await this.storage.delete(key).catch((error: unknown) => {
                    // Nothing names this object and nothing will collect it, so it stays in the bucket.
                    this.log.warn({ err: error, blobId: row.id, key }, "could not delete a compaction's debris");
                });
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
     * Either way the compressed object is left for `collectSuperseded` (collector.ts) rather than deleted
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
            const { body } = await this.objects.openStored(row);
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

    /** The text projection of a blob's bytes, for the search index. Empty until extraction runs. */
    async text(blobId: string): Promise<string> {
        const row = await this.ledger.byId(await this.ledger.canonical(blobId));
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

    /**
     * Where the announcements go. The app points it at `ContainerService.announce`, so a file being
     * attached reaches the sidebar, the search index and the container push through exactly the same
     * fan-out a rename does — rather than through a second one that would have to be kept in step.
     */
    attachChanged(announce: (event: ContainerChangeEvent) => void): void {
        this.ledger.attachChanged(announce);
    }
}

/** What every answer about a blob's content says, whether or not the bytes follow. */
type BlobContentHeaders = {
    contentType: string;
    disposition: string;
    etag: string;
    /** The file's own length, whatever a body carries. */
    fileLength: number;
};

/** What `headContent` answers: the headers of a `GET` without its body, or a 304. */
export type BlobContentHead =
    | (BlobContentHeaders & { status: 200; contentLength: number })
    | { status: 304; etag: string };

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

/** How often the repeating sweep is enqueued. Hourly: the grace period is measured in days. */
const gcSweepIntervalMs = 60 * 60 * 1000;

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
