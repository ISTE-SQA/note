import { Worker } from "bullmq";
import { createServer, type Server } from "node:http";
import type { Config } from "./config.js";
import { loadConfig } from "./config.js";
import { createLogger, type Logger } from "./logger.js";
import { PlatformClient } from "./platform.js";
import { RenderRefusal, Renderer } from "./renderer.js";
import { ShellProxy } from "./shell-proxy.js";

/**
 * The render service (D13, ADR 0006): a BullMQ worker on the `export` queue with a headless Chromium
 * behind it. It is its own process because it holds that Chromium, and nothing else in the system
 * should have to; it talks to the platform over HTTP like any other client, with a shared secret for
 * the two callbacks that report a job's outcome, and it holds no database or S3 credentials at all.
 *
 * The queue name and prefix are duplicated from `packages/server/src/jobs/queue.ts` rather than
 * imported. `@note/server` has no export surface — its `main` is the process entry point, and
 * importing it would boot a Fastify server inside this one — so a two-line duplicate is the smaller
 * problem. They must be kept in step; nothing but a job that is never delivered will say otherwise.
 */
const queueName = "export";
/** The non-test prefix from `queuePrefixFor`. A render service is never part of a test instance. */
const queuePrefix = "note";

interface ExportJobPayload {
    exportJobId: string;
}

async function main(): Promise<void> {
    const config = loadConfig();
    const log = createLogger(config);
    const platform = new PlatformClient(config);

    // The job's page names the public address, which a pod may not be able to resolve or trust
    // (ADR 0006). With a shell address on this network, pages load from loopback instead.
    const shellProxy = config.RENDER_SHELL_ORIGIN
        ? new ShellProxy({ api: config.API_ORIGIN, shell: config.RENDER_SHELL_ORIGIN }, log)
        : undefined;
    const pageOrigin = await shellProxy?.start();
    if (pageOrigin) {
        log.info(
            { pageOrigin, shell: config.RENDER_SHELL_ORIGIN, api: config.API_ORIGIN },
            "export pages load from loopback"
        );
    }
    const renderer = new Renderer(config, log, pageOrigin);

    const worker = new Worker<ExportJobPayload>(queueName, (job) => renderJob(job.data, { platform, renderer, log }), {
        connection: {
            url: config.REDIS_URL,
            // BullMQ blocks on Redis for its `brpoplpush`; a retry limit would abort those reads.
            maxRetriesPerRequest: null
        },
        prefix: queuePrefix,
        concurrency: config.RENDER_CONCURRENCY
    });

    worker.on("failed", (job, error) => {
        log.error({ err: error, jobId: job?.id, exportJobId: job?.data.exportJobId }, "export job failed");
    });
    worker.on("error", (error) => {
        // Connection trouble, mostly. BullMQ reconnects on its own; logging it is all there is to do.
        log.error({ err: error }, "worker error");
    });

    const health = serveHealth(config);

    let shuttingDown = false;
    const shutdown = async (signal: string): Promise<void> => {
        if (shuttingDown) {
            return;
        }
        shuttingDown = true;
        log.info({ signal }, "shutting down");
        health.close();
        // The worker first: it stops taking jobs and waits for the ones in flight, which still need
        // the browser to finish with.
        await worker.close().catch(() => undefined);
        await renderer.close();
        await shellProxy?.close();
        process.exit(0);
    };

    process.on("SIGINT", () => void shutdown("SIGINT"));
    process.on("SIGTERM", () => void shutdown("SIGTERM"));
    process.on("unhandledRejection", (reason) => {
        log.error({ err: reason }, "unhandled rejection");
    });

    log.info({ queue: `${queuePrefix}:${queueName}`, concurrency: config.RENDER_CONCURRENCY }, "render service ready");
}

/**
 * One export job: its details fetched (which marks it running), rendered, and the result or the
 * failure reported to the platform. A refusal is reported and not retried; anything else is
 * rethrown so BullMQ retries it.
 */
async function renderJob(
    data: ExportJobPayload,
    deps: { platform: PlatformClient; renderer: Renderer; log: Logger }
): Promise<void> {
    const { platform, renderer, log } = deps;
    const exportJobId = data.exportJobId;
    if (!exportJobId) {
        // Nothing to report a failure against; a malformed payload is a platform bug.
        throw new Error("an export job arrived with no export job id");
    }

    // Fetching the details is also what moves the job to `running`, so a job whose renderer
    // died mid-render is distinguishable from one that was never picked up.
    const details = await platform.details(exportJobId);
    log.info({ exportJobId, containerId: details.containerId, mimeType: details.mimeType }, "rendering");

    let bytes: Uint8Array;
    try {
        bytes = await renderer.render(details);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await platform.failure(exportJobId, describe(error));
        if (error instanceof RenderRefusal) {
            // Deterministic: retrying would produce the same refusal twice more and delay
            // nothing but the answer.
            log.info({ exportJobId, reason: message }, "render refused");
            return;
        }
        throw error;
    }

    await platform.result(exportJobId, bytes);
    log.info({ exportJobId, size: bytes.byteLength }, "rendered");
}

/**
 * A liveness probe, and the only HTTP this process serves. A worker with no port is a worker an
 * orchestrator cannot tell apart from a hung one (M9 deploys this to Kubernetes), and the e2e
 * suite needs something to wait for before it asks for an export.
 *
 * Deliberately not a readiness probe: it does not touch Redis or launch Chromium. "This process
 * is alive" is the whole claim, and a probe that restarted the pod over a Redis blip would be
 * worse than none — BullMQ reconnects by itself.
 */
function serveHealth(config: Config): Server {
    const health = createServer((request, response) => {
        if (request.url === "/health") {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ status: "ok", queue: queueName }));
            return;
        }
        response.writeHead(404).end();
    });
    health.listen(config.RENDER_HEALTH_PORT, config.RENDER_HEALTH_HOST);
    return health;
}

/**
 * What the person who asked for the export is shown. Deliberately the error's own message and nothing
 * more: a stack trace is for this process's log, and the URL that failed contains a live credential.
 */
function describe(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    return message.length > 0 ? message : "The render failed for an unknown reason.";
}

main().catch((error: unknown) => {
    // The logger may not exist yet — a bad configuration fails before it is built — so this one place
    // writes straight to stderr.
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exit(1);
});
