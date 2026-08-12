import type { SearchQuery, SearchResponse } from "@note/protocol";
import type { BlobService } from "../blobs/service.js";
import type { AclService } from "../containers/acl.js";
import type { ContainerService } from "../containers/service.js";
import type { CrdtService } from "../crdt/service.js";
import type { Database } from "../db/index.js";
import type { Jobs } from "../jobs/queue.js";
import type { Logger } from "../logger.js";

/**
 * Full-text search (Note.md §3.6, D6). One `search_document` row per container, maintained by a
 * background job whenever a container's CRDT settles, it is renamed, or a blob's text extraction
 * finishes; queried with `websearch_to_tsquery` and filtered by the same ACL walk as every other read.
 */
export class SearchService {
    constructor(
        private readonly db: Database,
        private readonly acl: AclService,
        private readonly containers: ContainerService,
        private readonly crdt: CrdtService,
        private readonly blobs: BlobService,
        private readonly jobs: Jobs,
        private readonly log: Logger
    ) {}

    /** Subscribes to the settle hook and registers the indexing job. Returns the unsubscribe. */
    start(): () => void {
        // Filled in by the search workpackage.
        return () => undefined;
    }

    async search(_userId: string, _query: SearchQuery): Promise<SearchResponse> {
        throw new Error("not implemented");
    }

    /** Recomputes one container's index row. Safe to run again at any time. */
    async index(_containerId: string): Promise<void> {
        throw new Error("not implemented");
    }

    /** Queues a reindex, debounced by container id. */
    async schedule(_containerId: string): Promise<void> {
        throw new Error("not implemented");
    }
}
