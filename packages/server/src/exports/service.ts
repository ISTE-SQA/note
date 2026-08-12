import type { ExportFormat, ExportJob } from "@note/protocol";
import type { BlobService } from "../blobs/service.js";
import type { Config } from "../config.js";
import type { AclService } from "../containers/acl.js";
import type { Database } from "../db/index.js";
import type { Jobs } from "../jobs/queue.js";
import type { Logger } from "../logger.js";

/**
 * Export rendering (Note.md D13). The platform never renders anything itself: it records the request,
 * queues it, and the render service — a separate process holding a headless Chromium — loads the
 * container's exportable projection (§5) and hands back a file.
 *
 * The permission question is answered here, once, when the job is created. The render service then
 * drives its browser with a token scoped to that one container and to reads only, so the render is
 * never able to see more than the person who asked for it could.
 */
export class ExportService {
    constructor(
        private readonly db: Database,
        private readonly acl: AclService,
        private readonly blobs: BlobService,
        private readonly jobs: Jobs,
        private readonly config: Config,
        private readonly log: Logger
    ) {}

    async create(_userId: string, _containerId: string, _format: ExportFormat): Promise<ExportJob> {
        throw new Error("not implemented");
    }

    async get(_userId: string, _jobId: string): Promise<ExportJob> {
        throw new Error("not implemented");
    }
}
