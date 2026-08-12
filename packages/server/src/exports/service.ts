import type { ExportFormat, ExportJob } from "@note/protocol";
import { eq } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { signRenderToken } from "../auth/tokens.js";
import type { BlobService } from "../blobs/service.js";
import type { Config } from "../config.js";
import type { AclService } from "../containers/acl.js";
import type { Database } from "../db/index.js";
import { exportJobs, users, type ExportJobRow } from "../db/schema.js";
import { badRequest, internal, notFound } from "../http/errors.js";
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

    async create(userId: string, containerId: string, format: ExportFormat): Promise<ExportJob> {
        // The whole of the access-control decision for this export, taken here and recorded by the
        // row's `requested_by`. Everything downstream — the render token, the browser session it
        // drives — descends from this one check (CLAUDE.md §4.2).
        await this.acl.require(userId, containerId, "view");

        const id = uuidv7();
        const [row] = await this.db
            .insert(exportJobs)
            .values({ id, containerId, requestedBy: userId, format, status: "queued" })
            .returning();
        if (!row) {
            throw internal("Could not record the export request");
        }

        // No handler for `export` is registered in this process: the render service consumes it, and
        // an API instance that quietly rendered would need a Chromium of its own (ADR 0006). A queue
        // nobody is listening to leaves the job `queued`, which is exactly what it is.
        await this.jobs.enqueue("export", { exportJobId: id });
        this.log.info({ exportJobId: id, containerId, format }, "queued an export");
        return toDto(row);
    }

    /**
     * Following a job. Anyone with `view` on the container may, not only the requester: the job
     * discloses the container's id, a format and a status, all of which that reader can already see,
     * and a workflow that exports on someone's behalf should be able to watch it finish. A revoked
     * grant takes the job with it, because the check runs on every read rather than at creation.
     */
    async get(userId: string, jobId: string): Promise<ExportJob> {
        const row = await this.row(jobId);
        await this.acl.require(userId, row.containerId, "view");
        return toDto(row);
    }

    /**
     * What the render service needs to do the work: which container, in which format, the URL of the
     * minimal shell page that mounts it, and the credential to load that page with. Called once per
     * job, by the render service and nobody else — the route in front of it is authenticated by the
     * shared secret, not by a user.
     */
    async renderDetails(jobId: string): Promise<RenderJobDetails> {
        const row = await this.row(jobId);
        const requestedBy = row.requestedBy;
        if (!requestedBy) {
            // The account was deleted between the request and the render. There is no longer anyone
            // whose permissions this should run with, and running with nobody's is not an option.
            throw badRequest("The account that requested this export no longer exists");
        }

        // ADR 0006 mints the token in `create`, next to the permission check. There is nowhere to put
        // it: `export_job` has no column for a token and the job payload is the job's id alone, so it
        // is minted here instead — after the same check, re-run against the same user, which
        // additionally catches a grant revoked while the job waited in the queue. A token minted at
        // creation would also have expired in any real backlog, which is the failure mode ADR 0006
        // rejects "the requesting user's own access token" for.
        await this.acl.require(requestedBy, row.containerId, "view");
        const [user] = await this.db.select({ role: users.role }).from(users).where(eq(users.id, requestedBy)).limit(1);
        if (!user) {
            throw badRequest("The account that requested this export no longer exists");
        }

        const token = await signRenderToken(this.config, {
            userId: requestedBy,
            role: user.role,
            containerId: row.containerId,
            familyId: `render:${row.id}`
        });

        const url = new URL(`/export/${row.containerId}`, this.config.PUBLIC_ORIGIN);
        url.searchParams.set("format", row.format);
        url.searchParams.set("token", token);

        await this.mark(row.id, { status: "running" });
        return {
            jobId: row.id,
            containerId: row.containerId,
            format: row.format as ExportFormat,
            url: url.toString(),
            token
        };
    }

    /**
     * The render came back with bytes. They are stored like any other bytes (ADR 0005) — the render
     * service has no S3 credentials and never touches the bucket — and referenced from the container
     * that was exported, so the orphan collector counts them and a deleted container takes its
     * exports with it.
     */
    async complete(jobId: string, bytes: Uint8Array): Promise<ExportJob> {
        const row = await this.row(jobId);
        if (row.status === "done" && row.blobId) {
            // A retried job whose first attempt already reported. Storing the bytes twice would
            // deduplicate onto the same object anyway; answering with what we have is cheaper and
            // leaves the first blob referenced rather than orphaning it.
            return toDto(row);
        }

        const blob = await this.blobs.store(bytes, contentTypeFor(row.format as ExportFormat), {
            containerId: row.containerId,
            role: "export",
            uploadedBy: row.requestedBy,
            safety: "safe"
        });
        const updated = await this.mark(jobId, {
            status: "done",
            blobId: blob.id,
            error: null,
            finishedAt: new Date()
        });
        this.log.info({ exportJobId: jobId, blobId: blob.id, size: bytes.byteLength }, "export rendered");
        return toDto(updated);
    }

    /** The render could not produce a file. The message is shown to whoever asked, so it is prose. */
    async fail(jobId: string, error: string): Promise<ExportJob> {
        const row = await this.mark(jobId, {
            status: "failed",
            // Bounded: this is written by another process and read into a toast.
            error: error.slice(0, 500),
            finishedAt: new Date()
        });
        this.log.warn({ exportJobId: jobId, reason: error }, "export failed");
        return toDto(row);
    }

    private async row(jobId: string): Promise<ExportJobRow> {
        const [row] = await this.db.select().from(exportJobs).where(eq(exportJobs.id, jobId)).limit(1);
        if (!row) {
            throw notFound("No such export job");
        }
        return row;
    }

    private async mark(jobId: string, values: Partial<ExportJobRow>): Promise<ExportJobRow> {
        const [row] = await this.db
            .update(exportJobs)
            .set({ ...values, updatedAt: new Date() })
            .where(eq(exportJobs.id, jobId))
            .returning();
        if (!row) {
            throw notFound("No such export job");
        }
        return row;
    }
}

/** Everything the render service is told about a job. Never leaves the internal routes. */
export interface RenderJobDetails {
    jobId: string;
    containerId: string;
    format: ExportFormat;
    /** The shell page to load, with the format and the render token already in its query string. */
    url: string;
    token: string;
}

/**
 * The stored file's type is decided here, from the format the job asked for, rather than taken from
 * whatever the renderer says it produced — the same rule ADR 0005 applies to a download's headers,
 * and for the same reason: the platform states what it holds.
 */
export function contentTypeFor(format: ExportFormat): string {
    switch (format) {
        case "pdf":
            return "application/pdf";
        case "png":
            return "image/png";
        case "svg":
            return "image/svg+xml";
    }
}

function toDto(row: ExportJobRow): ExportJob {
    return {
        id: row.id,
        containerId: row.containerId,
        format: row.format as ExportFormat,
        status: row.status,
        blobId: row.blobId,
        error: row.error,
        createdAt: row.createdAt.toISOString(),
        finishedAt: row.finishedAt?.toISOString() ?? null
    };
}
