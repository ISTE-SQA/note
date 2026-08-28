import pino from "pino";
import { BlobStorage } from "../blobs/storage.js";
import { loadConfig } from "../config.js";

/**
 * Creates the object storage bucket, and exits non-zero if it could not.
 *
 * The server creates it only in development (`app.ts`), on the reasoning that a production bucket is
 * provisioned with lifecycle and access rules the application has no business expressing. That is
 * right, and it left a gap: nothing provisioned one. A deployment then comes up entirely healthy —
 * every probe green, every workload Running — and fails on the first byte anybody stores, with a 500
 * whose cause (`NoSuchBucket`) is visible only in the server's log.
 *
 * So it is a bootstrap step like the migrations, and like them it runs once, before the server, and
 * is a no-op the second time.
 */
async function main(): Promise<void> {
    const config = loadConfig();
    const storage = new BlobStorage(config, pino({ level: config.LOG_LEVEL }));
    const result = await storage.createBucket();
    console.log(
        result === "created"
            ? `Created bucket "${config.S3_BUCKET}" at ${config.S3_ENDPOINT}.`
            : `Bucket "${config.S3_BUCKET}" is already there.`
    );
}

main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
});
