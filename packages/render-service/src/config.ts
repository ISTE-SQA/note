import { z } from "zod";

/**
 * The render service's configuration, validated once at startup exactly as the server's is
 * (`packages/server/src/config.ts`): nothing here reads `process.env` past this file, so a mistyped
 * variable fails the boot rather than surfacing as an undefined URL on the first job of the day.
 *
 * It is a deliberately short list. This process holds a browser and two credentials — the shared
 * secret for the platform's internal callbacks and the Redis connection — and it holds no database
 * credentials and no S3 credentials at all (ADR 0006). Anything it wants to know about a job it asks
 * the platform for.
 */
const configSchema = z.object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),

    /** Where the platform's API listens. Server-to-server, so it is the internal address, not the public one. */
    API_ORIGIN: z.url().default("http://127.0.0.1:8080"),
    /**
     * Where the static shell is served on the network this process is on — in a cluster,
     * `http://note-client.<namespace>.svc.cluster.local`. When set, the export page is loaded from a
     * loopback origin inside this process that sends `/api` to `API_ORIGIN` and everything else here,
     * instead of from the `PUBLIC_ORIGIN` address the job names (ADR 0006): a pod may be unable to
     * resolve that name or to trust the certificate behind it. Unset, the job's own URL is loaded,
     * which is right for a checkout, where that address is `localhost`.
     */
    RENDER_SHELL_ORIGIN: z.preprocess((value) => (value === "" ? undefined : value), z.url().optional()),
    /** The shared secret for the two internal callbacks. Without it this process can do nothing. */
    RENDER_SERVICE_TOKEN: z.string().min(1),

    REDIS_URL: z.string().min(1).default("redis://127.0.0.1:6379"),

    /** Where the liveness probe listens. Loopback by default; a pod overrides the host. */
    RENDER_HEALTH_HOST: z.string().default("127.0.0.1"),
    RENDER_HEALTH_PORT: z.coerce.number().int().min(1).max(65535).default(8090),

    /**
     * Renders in flight. Each one is a browser context with a page in it, so this is the real memory
     * knob; two is a sane default for a container that also has to hold Chromium itself.
     */
    RENDER_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),
    /**
     * How long one render may take, from navigation to the readiness signal. A page that never
     * settles must fail the job rather than hold a worker forever.
     */
    RENDER_TIMEOUT_MS: z.coerce
        .number()
        .int()
        .min(1000)
        .max(10 * 60_000)
        .default(30_000),
    /** Page size for PDFs, and the viewport width the page is laid out at. */
    RENDER_PAGE_FORMAT: z.string().default("A4"),
    RENDER_VIEWPORT_WIDTH: z.coerce.number().int().min(320).max(4096).default(1240),
    /**
     * Drops Chromium's own sandbox. Off by default and it should stay off: this process exists to run
     * plugin code from the browser's point of view, and that sandbox is the layer between a bad
     * bundle and the host. Turn it on only where the container runtime refuses to allow user
     * namespaces and the pod is isolated by other means.
     */
    RENDER_NO_SANDBOX: z
        .union([z.boolean(), z.enum(["true", "false", "1", "0"])])
        .default(false)
        .transform((value) => value === true || value === "true" || value === "1")
});

export type Config = z.infer<typeof configSchema>;

/** The service's configuration from the environment; throws with every problem named. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
    const result = configSchema.safeParse(env);
    if (!result.success) {
        const issues = result.error.issues.map((issue) => `  ${issue.path.join(".") || "(root)"}: ${issue.message}`);
        throw new Error(`Invalid render service configuration:\n${issues.join("\n")}`);
    }
    return result.data;
}
