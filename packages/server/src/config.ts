import { z } from "zod";

/**
 * All configuration comes from the environment and is validated once, at startup. Nothing in the
 * codebase reads `process.env` directly — a typo in a variable name must fail the boot, not surface
 * as `undefined` three hours into a session.
 */

const booleanish = z
    .union([z.boolean(), z.enum(["true", "false", "1", "0"])])
    .transform((value) => value === true || value === "true" || value === "1");

const configSchema = z
    .object({
        NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
        /**
         * The Redis key prefix every queue lives under. Defaults to one derived from `NODE_ENV`.
         *
         * Set it when **two instances of the same environment** share a Redis — a second dev stack
         * pointed at a mock model beside the one pointed at the real gateway, say. Without it the two
         * are one deployment as far as BullMQ is concerned, and a job enqueued by one is as likely to
         * be run by the other: the symptom is work that completes with the wrong configuration
         * entirely, which reads as a bug in whatever the work was.
         */
        QUEUE_PREFIX: z.string().min(1).max(64).optional(),
        LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),

        PORT: z.coerce.number().int().min(1).max(65535).default(8080),
        HOST: z.string().default("127.0.0.1"),
        PUBLIC_ORIGIN: z.url().default("http://localhost:4242"),

        DATABASE_URL: z.string().min(1),
        DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(200).default(10),

        REDIS_URL: z.string().min(1).default("redis://127.0.0.1:6379"),

        S3_ENDPOINT: z.string().min(1).default("http://127.0.0.1:9000"),
        S3_REGION: z.string().default("us-east-1"),
        S3_BUCKET: z.string().default("note"),
        S3_ACCESS_KEY_ID: z.string().default(""),
        S3_SECRET_ACCESS_KEY: z.string().default(""),
        S3_FORCE_PATH_STYLE: booleanish.default(true),

        /** Largest single upload the platform accepts. Refused before a ticket is issued, and
         * enforced again while the bytes stream past. */
        MAX_UPLOAD_BYTES: z.coerce
            .number()
            .int()
            .min(1)
            .default(256 * 1024 * 1024),
        /** Per-user total of referenced bytes. 0 disables the check (Note.md §13.4 is still open). */
        USER_QUOTA_BYTES: z.coerce.number().int().min(0).default(0),
        /**
         * How long an unreferenced blob survives before the collector deletes it. A file container
         * created and deleted in the same minute must not take a shared object with it, and an upload
         * in flight has no reference yet at all.
         */
        BLOB_GC_GRACE_SECONDS: z.coerce
            .number()
            .int()
            .min(60)
            .default(24 * 3600),
        /**
         * Text extraction over this many bytes is skipped. A 500 MB PDF would hold a worker for
         * minutes to produce a search entry nobody is waiting for.
         */
        EXTRACT_MAX_BYTES: z.coerce
            .number()
            .int()
            .min(0)
            .default(64 * 1024 * 1024),
        /**
         * Command that turns an image into text on stdout, `{}` standing for the file path. Empty
         * disables OCR, which is the default: tesseract is a sidecar, and an instance without one
         * indexes images by their title alone rather than failing (Note.md §3.6, "best-effort").
         */
        OCR_COMMAND: z.string().default(""),

        /**
         * Whether this process runs the background workers (indexing, extraction, GC). Off in the
         * render service and in any process that only serves HTTP.
         */
        WORKERS_ENABLED: booleanish.default(true),
        WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(4),

        /**
         * Lifetime of the token the render service drives its headless browser with. Short: it is a
         * bearer credential for one container, minted per job.
         */
        EXPORT_TOKEN_TTL: z.coerce.number().int().min(30).max(1800).default(300),
        /**
         * Shared secret the render service authenticates its two callbacks with. Empty disables those
         * routes outright — an instance that has not deployed a renderer must not expose an endpoint
         * that stores blobs and completes jobs on presentation of nothing at all.
         */
        RENDER_SERVICE_TOKEN: z.string().default(""),

        /**
         * Addresses the render service's internal callbacks are accepted from. Comma-separated; each
         * entry is an address or a CIDR block. Empty means "any address", which is what a development
         * checkout and the e2e suite need.
         *
         * The shared secret is the credential and this is not a second one — it is a blast radius.
         * `/api/internal/render/*` hands back a token scoped to somebody's container, and it sits on
         * the same listener as everything else, so a leaked secret should still not be usable from
         * outside the network the renderer runs in. Set it in production, and block `/api/internal/`
         * at the reverse proxy as well: this is the backstop for the day that rule is edited away.
         */
        RENDER_SERVICE_ALLOWED_IPS: z
            .string()
            .default("")
            .transform((value) =>
                value
                    .split(",")
                    .map((entry) => entry.trim())
                    .filter((entry) => entry.length > 0)
            ),

        AUTH_SECRET: z.string().min(8),
        /**
         * The key container secrets are encrypted with (D3, ADR 0010) — base64, 32 bytes. Empty means
         * "derive one from `AUTH_SECRET`", which keeps a development instance to one secret to manage
         * and is why this is not required.
         *
         * The cost of that default is worth stating plainly: rotating `AUTH_SECRET` then makes every
         * stored mailbox password undecryptable, and the accounts have to be reconfigured. Setting
         * this separates the two lifetimes, which is what a real deployment wants.
         */
        SECRETS_KEY: z.string().default(""),
        /**
         * The budget every route shares, per minute, counted per account where there is one and per
         * address otherwise. The limiter is registered globally, so this is the ceiling on anything
         * that does not name a number of its own — search, exports, plugin RPC, blob reads.
         *
         * Six hundred is a busy person with several tabs open and a document full of images, several
         * times over. It is configuration rather than a constant for the same reason the two below
         * are: the end-to-end suite drives eight browser contexts from one address.
         */
        API_RATE_LIMIT: z.coerce.number().int().min(30).max(1_000_000).default(600),
        /**
         * How many reverse proxies sit in front of this process. `0` — the default — means none, and
         * `request.ip` is then the address of the socket.
         *
         * It is a *count* rather than a boolean because that is the only form of the question with a
         * safe answer. `trustProxy: true` takes the leftmost entry of `X-Forwarded-For`, which is a
         * header the client writes: every address-keyed limit in the system, login included, was then
         * bypassed by varying it, and the rate limiting looked like it was working the whole time.
         * A count makes the platform skip exactly the hops it is actually behind and read the address
         * that its own proxy appended, which no client can forge.
         *
         * Set it to the number of proxies you actually have — usually 1.
         */
        TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(0),
        /**
         * Login attempts per minute, counted per address **and** account. Thirty stops credential
         * stuffing (which needs thousands) without getting in the way of anything a human does — and
         * it is a number rather than a constant because one thing in this repository is neither:
         * the end-to-end suite signs the same account in a few dozen times a minute, on purpose.
         */
        LOGIN_RATE_LIMIT: z.coerce.number().int().min(5).max(10_000).default(30),
        /**
         * Plugin asset requests per minute. Counted **per address**, unavoidably: the route is
         * unauthenticated by design (see `plugins/assets.ts`), so there is no account to count
         * against, and one office behind one NAT is one bucket.
         *
         * Six hundred is a first page load for a person with a few plugins installed, several times
         * over. It is a number rather than a constant for the same reason the one above is: the
         * end-to-end suite runs its spec files in parallel, and eight cold browser contexts pulling
         * every chunk of every plugin through one address is precisely the shape this refuses —
         * which showed up as plugin views that never mounted, in whichever spec happened to be
         * loading when the minute filled.
         */
        PLUGIN_ASSET_RATE_LIMIT: z.coerce.number().int().min(60).max(100_000).default(600),
        /**
         * Token refreshes per minute. Address-keyed for the same unavoidable reason as the two above:
         * the refresh cookie *is* the credential, so there is no principal on the request to count
         * against. Sixty is a tab that has been open a long time, several times over.
         *
         * Raised by the end-to-end run too — every test signs in a fresh browser context, and eight
         * workers doing that come from one address.
         */
        REFRESH_RATE_LIMIT: z.coerce.number().int().min(10).max(100_000).default(60),
        /** Access token lifetime in seconds. Short by design: the refresh cookie is the durable credential. */
        ACCESS_TOKEN_TTL: z.coerce.number().int().min(60).max(3600).default(900),
        /** Refresh token lifetime in seconds. Rotated on every use. */
        REFRESH_TOKEN_TTL: z.coerce
            .number()
            .int()
            .min(3600)
            .default(30 * 24 * 3600),

        /**
         * How long a plugin service token stays valid, in days. `0` — the default — means it never
         * lapses, which is what a development checkout and every deployment before this setting
         * existed rely on.
         *
         * It is worth setting. A service token is the widest credential in the system: it reaches
         * every container of its declared types, belonging to everybody, without an ACL (D9,
         * ADR 0010). A credential that broad should not also be a permanent one. Re-issuing is one
         * admin request and one restart of the service.
         */
        /**
         * How often to re-read every installed plugin's manifest from its origin and adopt it if the
         * build moved on, in milliseconds. `0` turns the clock off — the asset proxy still heals a
         * registration the moment it serves a 404 for a file the manifest named, which is the loud
         * half; what the clock adds is the quiet half, a manifest whose *fields* changed while every
         * asset still resolves.
         *
         * The default is on, and on everywhere rather than in development alone. The origin is
         * already trusted to serve the bundle the platform proxies into the shell — it can change what
         * the plugin *does* without touching the manifest at all — so a clock that keeps the
         * registration in step with it grants nothing that installing the plugin did not already
         * grant. What it removes is a class of failure where the two disagree and nothing says so.
         *
         * Ten seconds because a manifest is a few kilobytes and this is the latency of a rebuild
         * reaching the browser. An origin that is down costs one connection refused per tick.
         */
        PLUGIN_AUTO_REFRESH_MS: z.coerce.number().int().min(0).max(86_400_000).default(10_000),

        PLUGIN_SERVICE_TOKEN_TTL_DAYS: z.coerce.number().int().min(0).max(3650).default(0),

        SEED_ADMIN_EMAIL: z.string().default("admin@note.local"),
        SEED_ADMIN_PASSWORD: z.string().default(""),

        ENCRYPTION_KEY: z.string().default(""),

        /**
         * Plugin base URLs installed at boot if they are not installed already (Note.md §2.3).
         * Comma-separated. This is what makes a fresh checkout and the e2e suite turnkey — without it
         * a new database has no container types beyond `directory`.
         */
        PLUGIN_BOOTSTRAP_URLS: z
            .string()
            .default("")
            .transform((value) =>
                value
                    .split(",")
                    .map((url) => url.trim())
                    .filter((url) => url.length > 0)
            )
            .pipe(z.array(z.url())),

        /**
         * Who answers the agent (Note.md §8.1). `mock` is the development default because a laptop
         * has no GPU and the end-to-end suite must not need one; `litellm` is every real deployment,
         * where one proxy holds the keys, the budgets and the routing and the platform holds a URL.
         */
        LLM_PROVIDER: z.enum(["mock", "litellm"]).default("mock"),
        LLM_BASE_URL: z.string().default("http://127.0.0.1:4000"),
        LLM_API_KEY: z.string().default(""),
        LLM_MODEL: z.string().default("mock"),
        /**
         * The models offered in the chat's selector. Empty asks LiteLLM what the key is scoped to,
         * which is the right default; a list narrows that to the ones an instance wants people using.
         */
        LLM_MODELS: z
            .string()
            .default("")
            .transform((value) =>
                value
                    .split(",")
                    .map((model) => model.trim())
                    .filter((model) => model.length > 0)
            )
    })
    .superRefine((value, ctx) => {
        // `NODE_ENV` defaults to `development`, which is right for a checkout and catastrophic for a
        // deployment that forgets to set it: development is what takes `Secure` off the session
        // cookies and what lets the signing key in the repository through the two checks below. So
        // the origin decides. An instance serving an `https:` origin is a deployment whatever its
        // environment variable says, and it does not get development's defaults.
        if (value.NODE_ENV === "development" && value.PUBLIC_ORIGIN.startsWith("https:")) {
            ctx.addIssue({
                code: "custom",
                path: ["NODE_ENV"],
                message:
                    "PUBLIC_ORIGIN is https, so this is a deployment: set NODE_ENV=production " +
                    "(development turns off Secure cookies and permits the default AUTH_SECRET)"
            });
        }
        if (value.NODE_ENV !== "development" && value.AUTH_SECRET === "dev-insecure-change-me") {
            ctx.addIssue({
                code: "custom",
                path: ["AUTH_SECRET"],
                message: "AUTH_SECRET still has its development default; refusing to start outside development"
            });
        }
        if (value.NODE_ENV !== "development" && value.AUTH_SECRET.length < 32) {
            ctx.addIssue({
                code: "custom",
                path: ["AUTH_SECRET"],
                message: "AUTH_SECRET must be at least 32 characters outside development"
            });
        }
    });

export type Config = z.infer<typeof configSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
    const result = configSchema.safeParse(env);
    if (!result.success) {
        const issues = result.error.issues.map((issue) => `  ${issue.path.join(".") || "(root)"}: ${issue.message}`);
        throw new Error(`Invalid configuration:\n${issues.join("\n")}`);
    }
    return result.data;
}

let cached: Config | undefined;

/** The process-wide config. Tests build their own with {@link loadConfig} instead of touching this. */
export function config(): Config {
    cached ??= loadConfig();
    return cached;
}

export const isProduction = (c: Config): boolean => c.NODE_ENV === "production";
