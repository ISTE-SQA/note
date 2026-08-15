import { defineConfig, devices } from "@playwright/test";

/**
 * End-to-end tests run against the real stack: the real Fastify server, the real Postgres, the real
 * Vite dev server. Mocking the API here would test the mock — the whole point of this layer is to
 * catch the wiring that unit tests cannot see (cookie flags, the proxy, the router guard, reloads).
 *
 * Postgres must be up (`docker compose -f infra/docker-compose.yaml up -d`) and migrated. The suite
 * seeds its own accounts through the API, so it never depends on a particular database state.
 */
/**
 * Where the client is. `CLIENT_URL` overrides it, and pairs with the `CLIENT_PORT` that
 * `packages/client/vite.config.ts` reads: two checkouts of this repo on one machine cannot both own
 * 4242, and a suite that quietly tested the *other* one would pass or fail for reasons that have
 * nothing to do with the working tree it was started from.
 */
/**
 * The servers below get `.env` from their own npm scripts (`--env-file-if-exists`), but this process
 * does not, and it is the one that has to sign in as the seeded admin. Without this the suite falls
 * back to a hard-coded password and fails on any machine whose admin has a different one.
 *
 * It runs **before** the constants below, because every one of them may be answered by `.env`.
 */
try {
    process.loadEnvFile(".env");
} catch {
    // No `.env` — the defaults in `e2e/fixtures.ts` are the development ones and will do.
}

const clientUrl = process.env.CLIENT_URL ?? `http://127.0.0.1:${process.env.CLIENT_PORT ?? "4242"}`;

/**
 * The three ports the suite waits on, from the environment.
 *
 * They were hard-coded, and in a **second checkout** that is worse than inconvenient: `.env` moves
 * that stack to its own ports, `reuseExistingServer` then finds the *other* checkout's server
 * healthy on 8080, and the run attaches to it — deleting that stack's `Tests` directory and
 * asserting against its database. `CLIENT_URL` already existed for the client half of exactly this
 * problem; these three complete it, and default to the values a single checkout has always used.
 */
const apiPort = process.env.PORT ?? "8080";
const pluginPort = process.env.PLUGIN_ORIGIN_PORT ?? "4310";
const renderPort = process.env.RENDER_HEALTH_PORT ?? "8090";

export default defineConfig({
    testDir: "./e2e",
    // Deletes the `Tests` directory the whole suite keeps its fixtures in, so a run never starts on
    // top of the last one's leftovers. See `e2e/global-setup.ts` for why it is not a teardown.
    globalSetup: "./e2e/global-setup.ts",
    /**
     * A worker per spec file, each signed in as an account of its own (`e2e/fixtures.ts`).
     *
     * `fullyParallel` stays off, so the unit of parallelism is the **file**. That is not timidity: a
     * spec's tests share a `beforeAll`, share the account's one sidebar and — through `resetLayout` —
     * share the act of throwing every open tab away, so two tests of the same file running at once is
     * exactly the interleaving nothing here survives. Two *files* running at once is fine, because
     * the accounts are different and almost everything a test touches is per user.
     *
     * The number is capped near the file count on purpose: extra workers past that are browsers with
     * nothing to do, and every one of them is a Chromium against one Fastify and one Postgres.
     */
    fullyParallel: false,
    workers: process.env.CI ? 2 : 8,
    forbidOnly: Boolean(process.env.CI),
    retries: process.env.CI ? 1 : 0,
    reporter: process.env.CI ? "github" : "list",
    use: {
        baseURL: clientUrl,
        trace: "retain-on-failure",
        video: "off"
    },
    projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
    webServer: [
        {
            // The first-party plugins on their own origin, exactly as in production: the platform
            // fetches the manifest and proxies the assets. Built here rather than assumed, so a bare
            // `npm run test:e2e` on a clean checkout still has something to install.
            command: "npm run build:plugins && npm run dev:plugins",
            url: `http://127.0.0.1:${pluginPort}/`,
            reuseExistingServer: !process.env.CI,
            timeout: 120_000
        },
        {
            command: "npm run dev:server",
            url: `http://127.0.0.1:${apiPort}/api/health`,
            reuseExistingServer: !process.env.CI,
            timeout: 60_000,
            /**
             * Three rate limits, raised for the run.
             *
             * The suite signs in once per test — dozens of times a minute across eight workers, from
             * one address, which is precisely the shape `/api/auth/login`'s limit exists to refuse.
             * Refreshes and plugin assets are worse: both routes are unauthenticated by necessity (a
             * refresh cookie *is* the credential; `import()` cannot carry a header), so neither can
             * count per account, and every worker shares this machine's address.
             *
             * Raised here rather than worked around in the tests, because the tests are honest about
             * what they do and the limits are policy. Note that `reuseExistingServer` means a server
             * you already had running keeps its own value — `.env` carries the same numbers for that
             * case.
             */
            env: {
                ...process.env,
                LOGIN_RATE_LIMIT: "1000",
                REFRESH_RATE_LIMIT: "50000",
                PLUGIN_ASSET_RATE_LIMIT: "50000",
                /**
                 * And no language model. `agent.spec.ts` tests the wiring — the socket, the
                 * streaming, the tool round, the transcript — against a provider that always does
                 * the same thing; a real one turns those assertions into a coin flip on a machine
                 * that has to be up, which is not a stronger test but a flakier one with an external
                 * dependency. The same caveat as the limits above applies: a server that was already
                 * running keeps the provider it was started with, and the spec asks before it
                 * assumes.
                 */
                LLM_PROVIDER: "mock"
            }
        },
        {
            command: "npm run dev:client",
            url: clientUrl,
            reuseExistingServer: !process.env.CI,
            timeout: 60_000
        },
        {
            // The render service (D13). It holds a Chromium — launched on its first job, not here —
            // and without it an export would sit in the queue forever, which is not a failure any
            // assertion could tell apart from a slow one.
            command: "npm run dev:render",
            url: `http://127.0.0.1:${renderPort}/health`,
            reuseExistingServer: !process.env.CI,
            timeout: 60_000
        }
    ]
});
