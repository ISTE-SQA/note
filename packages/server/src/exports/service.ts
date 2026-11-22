import {
    containerExportAnswerSchema,
    exportAction,
    idSchema,
    mimeMatches,
    type ContainerExportRequest,
    type ExportJob
} from "@note/protocol";
import { and, eq } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { signRenderToken } from "../auth/tokens.js";
import type { BlobService } from "../blobs/service.js";
import type { Config } from "../config.js";
import type { AclService } from "../containers/acl.js";
import type { ContainerTypeRegistry } from "../containers/registry.js";
import type { Database } from "../db/index.js";
import { blobReferences, blobs, containers, exportJobs, users, type ExportJobRow } from "../db/schema.js";
import { badRequest, internal, notFound } from "../http/errors.js";
import type { Jobs } from "../jobs/queue.js";
import type { Logger } from "../logger.js";
import type { PluginRegistry } from "../plugins/registry.js";

/**
 * Exports (Note.md D13, ADR 0006). The platform records the request, answers the permission
 * question once, and then has the file made by **the cheapest thing that can make it**:
 *
 * 1. **The bytes already stored.** A type that declares `{ from: "blob" }` — a `file` — is exported
 *    in its own content type by handing back the blob it holds. Nothing runs and nothing is copied.
 * 2. **The plugin's service.** A type that declares `{ from: "service", mimeType }` has its service
 *    write the file (`container.export`) — an event's iCalendar, a citation's BibTeX.
 * 3. **The render service**, a separate process holding a headless Chromium, which loads the
 *    container's exportable projection (§5) and photographs, prints, or runs the page's
 *    `toExportBytes`. Everything else, and anything the service could not answer.
 *
 * The render service then drives its browser with a token scoped to that one container and to reads
 * only, so a render is never able to see more than the person who asked for it could; a service is
 * called with that person's id and reaches only what its own manifest declares (ADR 0010).
 */
export class ExportService {
    constructor(
        private readonly db: Database,
        private readonly acl: AclService,
        private readonly blobs: BlobService,
        private readonly jobs: Jobs,
        private readonly config: Config,
        private readonly log: Logger,
        private readonly types: Pick<ContainerTypeRegistry, "describeType">,
        private readonly plugins: Pick<PluginRegistry, "callBackend">
    ) {
        jobs.register("export.service", ({ exportJobId }) => this.produce(exportJobId));
    }

    async create(userId: string, containerId: string, mimeType: string): Promise<ExportJob> {
        // The whole of the access-control decision for this export, taken here and recorded by the
        // row's `requested_by`. Everything downstream — the render token, the service call — descends
        // from this one check (CLAUDE.md §4.2).
        await this.acl.require(userId, containerId, "view");

        const id = uuidv7();
        const route = await this.routeFor(containerId, mimeType);
        if (route.kind === "stored") {
            // Done before it was queued: the export is a blob this container already references, so
            // there is no job to run and no second reference to write — which is also why a file sent
            // as itself can never be traced back to itself as "the thing it was exported from".
            const [row] = await this.db
                .insert(exportJobs)
                .values({
                    id,
                    containerId,
                    requestedBy: userId,
                    mimeType,
                    status: "done",
                    blobId: route.blobId,
                    finishedAt: new Date()
                })
                .returning();
            if (!row) {
                throw internal("Could not record the export request");
            }
            this.log.info({ exportJobId: id, containerId, mimeType, blobId: route.blobId }, "exported a stored blob");
            return toDto(row);
        }

        const [row] = await this.db
            .insert(exportJobs)
            .values({ id, containerId, requestedBy: userId, mimeType, status: "queued" })
            .returning();
        if (!row) {
            throw internal("Could not record the export request");
        }

        // `export` has no handler in this process: the render service consumes it, and an API instance
        // that quietly rendered would need a Chromium of its own (ADR 0006). `export.service` does —
        // it is one HTTP call to the plugin's service.
        await this.jobs.enqueue(route.kind === "service" ? "export.service" : "export", { exportJobId: id });
        this.log.info({ exportJobId: id, containerId, mimeType, via: route.kind }, "queued an export");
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
        url.searchParams.set("type", row.mimeType);
        url.searchParams.set("token", token);

        await this.mark(row.id, { status: "running" });
        return {
            jobId: row.id,
            containerId: row.containerId,
            mimeType: row.mimeType,
            url: url.toString(),
            token
        };
    }

    /**
     * The render or the service came back with bytes. They are stored like any other bytes (ADR 0005)
     * — neither producer has S3 credentials or touches the bucket — and referenced from the container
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

        const blob = await this.blobs.store(bytes, row.mimeType, {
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
        this.log.info({ exportJobId: jobId, blobId: blob.id, size: bytes.byteLength }, "export produced");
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

    /**
     * The `export.service` job: one call to the plugin's service, and the render service if that
     * call does not end in a file.
     *
     * **Any** failure hands the job on rather than failing it — a service that is down, has no token,
     * predates the action, or answered with nothing. The page's `toExportBytes` still exists for every
     * type that declares a service export, so the render service can always make the same file the
     * slow way, and "the calendar service was restarting" is not a reason for somebody's mail to go
     * without its appointment.
     */
    private async produce(jobId: string): Promise<void> {
        const row = await this.row(jobId);
        if (row.status !== "queued") {
            return;
        }
        const requestedBy = row.requestedBy;
        if (!requestedBy) {
            await this.fail(jobId, "The account that requested this export no longer exists");
            return;
        }
        // Again, for the reason `renderDetails` gives: a grant can be revoked while a job waits.
        try {
            await this.acl.require(requestedBy, row.containerId, "view");
        } catch {
            await this.fail(jobId, "The container is no longer available to the account that asked");
            return;
        }

        const route = await this.routeFor(row.containerId, row.mimeType);
        if (route.kind !== "service") {
            // The manifest changed under a queued job. Whatever it says now, a browser can make it.
            await this.jobs.enqueue("export", { exportJobId: jobId });
            return;
        }

        const request = await this.exportRequest(requestedBy, row.mimeType);

        await this.mark(jobId, { status: "running" });
        try {
            const answer = containerExportAnswerSchema.parse(
                await this.plugins.callBackend(route.pluginId, {
                    containerId: row.containerId,
                    containerType: route.containerType,
                    userId: requestedBy,
                    action: exportAction,
                    permission: "view",
                    payload: request
                })
            );
            const bytes = new Uint8Array(Buffer.from(answer.data, "base64"));
            if (bytes.byteLength === 0) {
                throw new Error("the service answered with an empty file");
            }
            await this.complete(jobId, bytes);
        } catch (error) {
            this.log.warn(
                { err: error, exportJobId: jobId, pluginId: route.pluginId, mimeType: row.mimeType },
                "the plugin's service did not make the export; handing it to the render service"
            );
            await this.mark(jobId, { status: "queued" });
            await this.jobs.enqueue("export", { exportJobId: jobId });
        }
    }

    /** What the plugin's service is asked for: the type, and who asked as a page would see them. */
    private async exportRequest(requestedBy: string, mimeType: string): Promise<ContainerExportRequest> {
        const [user] = await this.db
            .select({ displayName: users.displayName, email: users.email })
            .from(users)
            .where(eq(users.id, requestedBy))
            .limit(1);
        return {
            mimeType,
            // What a page reads as `ctx.platform.user`: an appointment of ours is organised by us, and
            // the envelope carries only an id.
            requestedBy: { displayName: user?.displayName ?? "", email: user?.email ?? "" }
        };
    }

    /** Which producer this export goes to — the first declaration of the type's that fits. */
    private async routeFor(containerId: string, mimeType: string): Promise<ExportRoute> {
        const [container] = await this.db
            .select({ type: containers.type, config: containers.config })
            .from(containers)
            .where(eq(containers.id, containerId))
            .limit(1);
        if (!container) {
            return { kind: "render" };
        }
        let descriptor;
        try {
            descriptor = await this.types.describeType(container.type);
        } catch {
            // A type nobody provides any more. The export page will say so, in the job's error.
            return { kind: "render" };
        }

        for (const declared of descriptor.exports) {
            if (declared.from === "blob") {
                const config = (container.config as Record<string, unknown> | null) ?? {};
                const blobId = config[declared.configKey];
                if (typeof blobId === "string" && (await this.holds(containerId, blobId, mimeType))) {
                    return { kind: "stored", blobId };
                }
            } else if (mimeMatches(mimeType, declared.mimeType)) {
                return { kind: "service", pluginId: descriptor.pluginId, containerType: container.type };
            }
        }
        return { kind: "render" };
    }

    /**
     * Whether this container references this blob, verified and ready, **in exactly this type**.
     *
     * All three, because `config` is written by whoever may edit the container: a blob id there that
     * the container does not reference is a way to have the platform hand out somebody else's bytes,
     * and one of another type is a request for a conversion — a PNG asked of a JPEG — that only a
     * render can answer.
     */
    private async holds(containerId: string, blobId: string, mimeType: string): Promise<boolean> {
        if (!idSchema.safeParse(blobId).success) {
            return false;
        }
        const [row] = await this.db
            .select({ contentType: blobs.contentType })
            .from(blobReferences)
            .innerJoin(blobs, eq(blobs.id, blobReferences.blobId))
            .where(
                and(
                    eq(blobReferences.containerId, containerId),
                    eq(blobReferences.blobId, blobId),
                    eq(blobReferences.verified, true),
                    eq(blobs.status, "ready")
                )
            )
            .limit(1);
        return row !== undefined && row.contentType.toLowerCase() === mimeType.toLowerCase();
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

type ExportRoute =
    | { kind: "stored"; blobId: string }
    | { kind: "service"; pluginId: string; containerType: string }
    | { kind: "render" };

/** Everything the render service is told about a job. Never leaves the internal routes. */
export interface RenderJobDetails {
    jobId: string;
    containerId: string;
    /**
     * What was asked for. The render service reads it only to decide between a screenshot and a
     * paginated print; anything it does not recognise is the export page's to answer, and it hands
     * the bytes back rather than photographing something (§5.2).
     */
    mimeType: string;
    /** The shell page to load, with the type and the render token already in its query string. */
    url: string;
    token: string;
}

function toDto(row: ExportJobRow): ExportJob {
    return {
        id: row.id,
        containerId: row.containerId,
        mimeType: row.mimeType,
        status: row.status,
        blobId: row.blobId,
        error: row.error,
        createdAt: row.createdAt.toISOString(),
        finishedAt: row.finishedAt?.toISOString() ?? null
    };
}
