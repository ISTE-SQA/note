import { eq } from "drizzle-orm";
import type { Config } from "../config.js";
import type { Database } from "../db/index.js";
import { blobReferences, blobs } from "../db/schema.js";
import type { Jobs } from "../jobs/queue.js";
import type { Logger } from "../logger.js";
import { extractText } from "./extract.js";
import type { BlobLedger } from "./ledger.js";
import type { StoredObjects } from "./stored-object.js";

/**
 * How long an `index` job waits before it runs. The delay is the debounce (ADR 0006), and it matches
 * `SearchService`'s own so that a container being written to and given a file at the same moment is
 * still indexed once.
 */
export const indexDelay = 500;

/**
 * The `extract` job (Note.md §5): a blob's bytes turned into the text the search index reads, and
 * every container holding them reindexed once that is settled.
 *
 * A module of its own because it is a background job with its own outcome column and its own rule
 * about failure — nothing in it throws — rather than a step of any request.
 */
export class BlobExtraction {
    constructor(
        private readonly db: Database,
        private readonly jobs: Jobs,
        private readonly config: Config,
        private readonly log: Logger,
        private readonly ledger: BlobLedger,
        private readonly objects: StoredObjects
    ) {}

    /**
     * The `extract` job. Nothing in here throws: a PDF the platform cannot parse is a search result
     * that is a little poorer, not work to retry three times with backoff, and the status column is
     * where that outcome belongs.
     */
    async runExtraction(blobId: string): Promise<void> {
        try {
            const row = await this.ledger.byId(blobId);
            if (!row || row.status !== "ready" || row.extractionStatus !== "pending") {
                return;
            }
            if (row.size > this.config.EXTRACT_MAX_BYTES) {
                this.log.debug({ blobId, size: row.size }, "blob too large to extract text from");
                await this.finishExtraction(blobId, "unsupported", null);
                await this.reindexReferencing(blobId);
                return;
            }

            const bytes = await this.objects.readAll(row);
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
