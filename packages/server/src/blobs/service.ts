import type { Blob, BlobSafety, CreateUploadRequest, UploadTicket } from "@note/protocol";
import type { Actor } from "../auth/principal.js";
import type { Config } from "../config.js";
import type { AclService } from "../containers/acl.js";
import type { Database } from "../db/index.js";
import type { Jobs } from "../jobs/queue.js";
import type { Logger } from "../logger.js";
import type { BlobStorage } from "./storage.js";

/**
 * Blobs (Note.md §3.4, §7.2): content-addressed bytes in object storage, reference-counted by the
 * containers that hold them.
 *
 * Access is always asked *through a container*. A blob has no ACL of its own — deduplication means the
 * same object can belong to a mail attachment and to a file container owned by someone else — so every
 * method takes the container the caller claims to be reading it through, checks that the reference
 * exists, and then goes through the one guard like everything else (CLAUDE.md §4.2).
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
        // Filled in by the blob workpackage.
    }

    /** Step one of an upload: quota and size checks, deduplication, and a presigned PUT. */
    async requestUpload(_userId: string, _request: CreateUploadRequest): Promise<UploadTicket> {
        throw new Error("not implemented");
    }

    /**
     * Step three: the platform reads the object back, verifies its digest against the one the uploader
     * claimed, and only then marks the blob usable and queues its text extraction.
     */
    async completeUpload(_userId: string, _blobId: string, _containerId: string): Promise<Blob> {
        throw new Error("not implemented");
    }

    async get(_actor: Actor, _blobId: string, _containerId: string): Promise<Blob> {
        throw new Error("not implemented");
    }

    /** Everything a container references, for a viewer that was given the container and not the blob. */
    async listForContainer(_actor: Actor, _containerId: string): Promise<Blob[]> {
        throw new Error("not implemented");
    }

    /** A presigned URL for the bytes. The caller redirects to it rather than proxying it. */
    async contentUrl(
        _actor: Actor,
        _blobId: string,
        _containerId: string,
        _options: { download: boolean }
    ): Promise<string> {
        throw new Error("not implemented");
    }

    /** The `safe`/`unsafe` override (§7.2). */
    async setSafety(_actor: Actor, _blobId: string, _containerId: string, _safety: BlobSafety): Promise<Blob> {
        throw new Error("not implemented");
    }

    /**
     * Stores bytes the platform itself produced — a render's output — and references them from a
     * container. No presigning, because there is no browser in this path.
     */
    async store(
        _bytes: Uint8Array,
        _contentType: string,
        _options: { containerId: string; role: string; uploadedBy?: string | null; safety?: BlobSafety }
    ): Promise<Blob> {
        throw new Error("not implemented");
    }

    /** Drops a container's reference to a blob, decrementing the count the collector reads. */
    async dereference(_blobId: string, _containerId: string, _role?: string): Promise<void> {
        throw new Error("not implemented");
    }

    /** Deletes objects nothing has referenced for longer than the grace period. Returns how many. */
    async collectOrphans(): Promise<number> {
        throw new Error("not implemented");
    }

    /** The §5 text projection of a blob's bytes, for the search index. Empty until extraction runs. */
    async text(_blobId: string): Promise<string> {
        throw new Error("not implemented");
    }
}
