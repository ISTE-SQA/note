import { z } from "zod";
import type { Config } from "./config.js";

/**
 * The render service's whole view of the platform: three endpoints behind a shared secret (ADR 0006).
 * It has no database and no bucket, so a job's details, the file it produced and the failure it hit
 * all travel over HTTP like any other client's traffic.
 */

/**
 * The two this service can make out of any container's printable projection. Everything else the
 * platform may ask for is a container type answering for itself, and this service never learns what
 * those are: it loads the same page, and the page hands back bytes instead of holding still to be
 * photographed (§5.2).
 */
export const PDF = "application/pdf";
/** A screenshot. */
export const PNG = "image/png";

const renderJobDetailsSchema = z.object({
    jobId: z.uuid(),
    containerId: z.uuid(),
    mimeType: z.string().min(3),
    /** The shell page to load. The render token is already in its query string. */
    url: z.url(),
    token: z.string().min(1)
});

export type RenderJobDetails = z.infer<typeof renderJobDetailsSchema>;

/** The render service's calls to the platform: a job's details, and its result or failure. */
export class PlatformClient {
    constructor(private readonly config: Config) {}

    async details(exportJobId: string): Promise<RenderJobDetails> {
        const response = await this.send(`/api/internal/render/jobs/${exportJobId}`, { method: "GET" });
        const parsed = renderJobDetailsSchema.safeParse(await response.json());
        if (!parsed.success) {
            throw new Error(`the platform described job ${exportJobId} in a shape this service does not understand`);
        }
        return parsed.data;
    }

    /** The rendered file. Raw bytes, not base64: a PDF is megabytes and this hop is server to server. */
    async result(exportJobId: string, bytes: Uint8Array): Promise<void> {
        await this.send(`/api/internal/render/jobs/${exportJobId}/result`, {
            method: "POST",
            headers: { "content-type": "application/octet-stream" },
            // Copied into a Uint8Array backed by a plain ArrayBuffer: `fetch`'s body type excludes a
            // view over a `SharedArrayBuffer`, and a `Buffer` from Playwright is typed as a view over
            // either. The copy is one memcpy of a file the process is already holding whole.
            body: new Uint8Array(bytes)
        });
    }

    /** Reported instead of the bytes. The message is shown to whoever asked, so it is written for them. */
    async failure(exportJobId: string, error: string): Promise<void> {
        await this.send(`/api/internal/render/jobs/${exportJobId}/failure`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ error })
        });
    }

    private async send(path: string, init: RequestInit): Promise<Response> {
        const response = await fetch(new URL(path, this.config.API_ORIGIN), {
            ...init,
            headers: {
                ...init.headers,
                authorization: `Bearer ${this.config.RENDER_SERVICE_TOKEN}`
            }
        });
        if (!response.ok) {
            // The body is the platform's own error envelope; it is small and it says what is wrong,
            // which is exactly what the operator reading this log needs.
            throw new Error(`${init.method} ${path} answered ${response.status}: ${await response.text()}`);
        }
        return response;
    }
}
