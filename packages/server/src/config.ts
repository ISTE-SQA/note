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
         * Whether this instance **writes** compressed objects (ADR 0005) — the compaction sweep and
         * the inline compression in `BlobService.store` alike.
         *
         * **Off by default, and the reason is a rolling deploy.** A server from before this existed
         * reads `storage_key` and serves the bytes; it has never heard of `encoding`, so handed a
         * compacted row it answers a zstd frame as though it were the PDF. During a rollout both
         * versions are up at once — and if the new pod never passes its readiness probe, the old one
         * goes on serving every request while the new one's sweep works through the bucket. That is a
         * corrupt download with a 200 on it, which is the worst shape a bug can have.
         *
         * So the release that introduces this is purely additive: it *reads* `encoding` everywhere
         * and writes nothing compressed. **Turn it on once every replica is running a version that
         * understands the column**, which for a single-instance deployment is the moment the rollout
         * finishes. There is no hurry — what it compresses is what is already stored, and that is not
         * going anywhere.
         *
         * Turning it off again stops new compaction and undoes none: a compacted row is still served
         * from its compressed object, because the read path does not consult this at all.
         */
        BLOB_COMPACTION_ENABLED: z
            .enum(["true", "false"])
            .default("false")
            .transform((value) => value === "true"),
        /**
         * How long a container stays in the trash before the sweep deletes it for good (ADR 0123).
         *
         * **There is no "never".** A trash that never empties is a soft delete that never ends, and
         * this platform has exactly one soft-deleted table on purpose; the minimum is a day so that a
         * misconfiguration cannot turn "the trash" into "delete immediately, twice as slowly".
         */
        TRASH_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(7),
        /**
         * How long a change is left alone before the change feed will let a watermark past it
         * (ADR 0103).
         *
         * The clock is a sequence, and a sequence has gaps that can commit out of order: a
         * transaction can take `rev = 100` and commit after one that took 101, so a reader that
         * stored 101 would never see 100. While the desktop copy also walked the whole instance once
         * a day that was a self-healing imprecision; without that walk it is permanent, and for a
         * *removal* permanent means a copy keeps a container that no longer exists for ever.
         *
         * So it has to exceed the longest transaction that writes containers. A minute is far past
         * anything this platform does on a request, and the cost of being generous is only that a
         * background copy is at most a minute behind — which nobody can perceive.
         *
         * **Zero is for tests**, which create a row and read the feed in the same tick. The dev stack
         * sets a couple of seconds, so the mechanism is exercised rather than switched off.
         */
        CHANGE_SETTLE_SECONDS: z.coerce.number().int().min(0).max(3600).default(60),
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
         * Firebase Cloud Messaging, for pushing notifications to phones (ADR 0211). A Google service
         * account's JSON key — a path to the file, or the JSON itself (or base64 of it, for an
         * environment that cannot carry newlines). Both empty means no pushes: devices still register,
         * and are told nothing will be delivered.
         *
         * What travels through Google is sealed with a key per account that Google never sees, so this
         * credential decides whether a push can be *sent*, never what one says.
         */
        FCM_SERVICE_ACCOUNT_FILE: z.string().default(""),
        FCM_SERVICE_ACCOUNT: z.string().default(""),
        /** Where FCM's v1 API is. Only a test points it anywhere else. */
        FCM_ENDPOINT: z.url().default("https://fcm.googleapis.com"),
        /**
         * The budget for everything that **changes** something, per minute, counted per account where
         * there is one and per address otherwise: writes, and the POSTs whose answer is a computation
         * somewhere else — search, exports, plugin RPC, a turn with a model.
         *
         * Six hundred is a busy person with several tabs open, several times over. It is
         * configuration rather than a constant for the same reason the others here are: the
         * end-to-end suite drives eight browser contexts from one address.
         *
         * **Reads have their own, much larger budget** — see {@link API_READ_RATE_LIMIT}, and the
         * registration in `http/app.ts` for why they are separate buckets rather than one number.
         */
        API_RATE_LIMIT: z.coerce.number().int().min(30).max(1_000_000).default(600),
        /**
         * The budget for `GET`, per minute, in a bucket of its own.
         *
         * **Why this is not the same number.** A limit is a statement about what a request costs, and
         * the two kinds do not cost the same: a `GET` here is a primary-key or index read out of this
         * platform's own database and object store, while the expensive things — a full-text query,
         * an export, a mirror, an RPC into a plugin service, a model turn — are all `POST` by design,
         * because each of them creates a job or a query rather than fetching a row. One number over
         * both meant the cheap half was throttled by a ceiling chosen for the expensive half.
         *
         * **What made that visible.** The desktop app's "Everything" walk (ADR 0041) copies an
         * instance by asking for the same URLs a client would, four requests per container. Against
         * six hundred a minute — minus the tenth it leaves for the person using the app — a ten
         * thousand container instance takes over an hour, and the walk spends most of it asleep
         * waiting out windows it did not need. The limit was doing nothing about load and everything
         * about making a supported feature unusable.
         *
         * **Thirty thousand, and the number is measured rather than guessed.** On the development box
         * — the whole stack running, Postgres beside it — `GET /api/containers/:id` answers at 176/s
         * against one connection, 800/s against six and 1380/s against twenty-four. Six hundred a
         * minute is *ten a second*: two orders of magnitude below what the process can do, which is
         * not a safety margin, it is a number nobody had measured. Five hundred a second per session
         * leaves the server most of its capacity while letting one caller copy an instance in
         * minutes instead of hours.
         *
         * It is still a ceiling, and that is deliberate: a runaway loop is caught, and one session
         * cannot take the whole process. What it is not any more is a pacing mechanism for a feature
         * that is supposed to work.
         */
        API_READ_RATE_LIMIT: z.coerce.number().int().min(60).max(10_000_000).default(30_000),
        /**
         * The addresses `X-Forwarded-*` may be believed from: the reverse proxies that actually sit
         * in front of this process, as IPs or CIDR blocks, comma-separated. Empty — the default —
         * trusts nobody, and `request.ip` is the address of the socket.
         *
         * **A list, and never a hop count.** `trustProxy: true` reads the leftmost `X-Forwarded-For`
         * entry, which is a header the client writes, so every address-keyed limit here — login
         * above all — would be one forged header away from being unlimited. Skipping a known number
         * of hops instead does not fix it: a hop count **cannot validate the immediate peer**, which
         * is the one-line reason fastify disabled that mode outright in 5.12.1
         * (GHSA-3m5p-2c4r-xxw2). A client that reaches this process directly and sends its own
         * `X-Forwarded-For: a, b` is a client whose forged entries a count walks back through
         * exactly as if a proxy had written them.
         *
         * Validating the peer is the whole of the fix, and it is what a list of addresses does: an
         * `X-Forwarded-For` arriving from a machine that is not on this list is not read at all. In
         * Kubernetes the immediate peer is the gateway's pod, so the pod network is the answer and
         * the deployment passes `pod_cidr`. Behind nginx on the same host it is `127.0.0.1`.
         *
         * Getting it *wrong* is safe in the direction that matters: too narrow a list means every
         * request looks like it comes from the proxy, so the limits are shared and too strict. Too
         * wide is what this variable exists to prevent, which is why it has no permissive default.
         */
        TRUSTED_PROXIES: z
            .string()
            .default("")
            .transform((value) =>
                value
                    .split(",")
                    .map((entry) => entry.trim())
                    .filter((entry) => entry.length > 0)
            ),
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
         * **Six thousand, and it was six hundred.** A first page load for a person with a few plugins
         * installed is a few hundred chunks, so the old number was a couple of page loads — which
         * held for a browser and not for the two callers that fetch *whole* bundles: the end-to-end
         * suite, eight cold contexts through one address, and the desktop app's plugin-asset pass
         * (ADR 0102), which copies every file of every plugin so that what has been copied can also
         * be opened. Both hit it, and both look like something else when they do — plugin views that
         * never mount, in whichever spec happened to be loading when the minute filled.
         *
         * This is the same misjudgement as the one {@link API_READ_RATE_LIMIT} documents, in a
         * smaller place: an asset is an immutable, content-hashed file served out of object storage,
         * which is about the cheapest thing this process does, and it was carrying a ceiling sized
         * for something expensive. The e2e suite and the dev `.env` both raise it, and a default that
         * every real deployment overrides is a default that is wrong.
         */
        PLUGIN_ASSET_RATE_LIMIT: z.coerce.number().int().min(60).max(100_000).default(6_000),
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
         * The model that names a conversation after its first answer. Empty uses the model the turn
         * ran on; a small, fast one is the better choice where the proxy has one, since a title is a
         * few words and nobody should wait on a large model for them.
         */
        LLM_TITLE_MODEL: z.string().default(""),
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

/** Parses the environment into a `Config`, throwing one error that lists every invalid variable. */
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
