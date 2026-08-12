import { z } from "zod";
import { idSchema } from "./ids.js";

/**
 * Export rendering (Note.md D13). A container's exportable projection (§5) is rendered by a headless
 * browser on the server, not by the tab that asked for it: a workflow that mails a report and an agent
 * that exports a document both run with nobody watching.
 *
 * The request is therefore a job, not a response. The client polls the job; a workflow awaits it.
 */

export const exportFormats = ["pdf", "png", "svg"] as const;
export type ExportFormat = (typeof exportFormats)[number];

export const exportJobStatuses = ["queued", "running", "done", "failed"] as const;
export type ExportJobStatus = (typeof exportJobStatuses)[number];

export const createExportRequestSchema = z.object({
    format: z.enum(exportFormats).default("pdf")
});

export type CreateExportRequest = z.infer<typeof createExportRequestSchema>;

export const exportJobSchema = z.object({
    id: idSchema,
    containerId: idSchema,
    format: z.enum(exportFormats),
    status: z.enum(exportJobStatuses),
    /** The rendered file, once there is one. Fetch it through the blob content route. */
    blobId: idSchema.nullable(),
    /** Set only on `failed`, and phrased for the person who asked, not for a log. */
    error: z.string().nullable(),
    createdAt: z.iso.datetime(),
    finishedAt: z.iso.datetime().nullable()
});

export type ExportJob = z.infer<typeof exportJobSchema>;
