import { defineConfig, devices } from "@playwright/test";
import { freemem } from "node:os";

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
/**
 * Eight workers, or as many as there is memory for — whichever is smaller.
 *
 * `freemem()` rather than `totalmem()`: what matters is what is left after whatever else this machine
 * is running, and a dev stack is fourteen build watchers and a dozen services. Roughly 1.5 GB a
 * worker, which is a Chromium with a few pages open plus its share of the server it is hammering, and
 * never fewer than two — below that the suite takes long enough that somebody stops running it, which
 * is a worse failure than a slow one.
 */
function workersForThisMachine(): number {
    const free = freemem() / 1024 ** 3;
    return Math.max(2, Math.min(8, Math.floor(free / 1.5)));
}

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
     *
     * **And capped again by what the machine actually has free**, because eight of them is about
     * 4 GB and the box this runs on is also holding a dev stack. On 2026-08-29 a run was OOM-killed
     * partway through with the swap full — the cause was ten leaked build watchers holding 10 GB
     * (`npm run dev:doctor`, and `scripts/plugin-dev.mjs` for why they leaked), and the run was what
     * fell over rather than what was wrong. That leak is fixed; this is the seatbelt, because the
     * failure it prevents is expensive and indiscriminate. A run that is killed halfway reports
     * "N did not run" **with exit code 0**, which reads exactly like a suite that passed.
     */
    fullyParallel: false,
    /**
     * Ten seconds for an assertion, where Playwright's default is five.
     *
     * Not a way of tolerating a slow product: an assertion that passes still passes as fast as it
     * ever did, and the 30s **test** timeout below is untouched, so anything genuinely stuck still
     * fails and fails quickly. What this changes is the margin under load. Eight browsers, a Fastify
     * server and a Postgres share this machine, and a renderer that waits its turn for a few hundred
     * milliseconds at the wrong moment is the whole of the difference between five seconds and six.
     *
     * The suite had been buying that margin one assertion at a time — there are some forty
     * `{ timeout: 10_000 }` and `{ timeout: 20_000 }` overrides in these specs, each added the day a
     * particular line went red in a full run and passed on its own. The ones nobody had got to yet
     * are what failed: a chat's message count, a sidebar row after a reveal. This is the same
     * decision made once, in the place it belongs.
     */
    expect: { timeout: 10_000 },
    workers: process.env.CI ? 2 : workersForThisMachine(),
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
            // The first-party plugins where production serves them — the ones with a service from
            // that service (ADR 0233), the rest from an origin of their own — and the platform fetches
            // the manifest and proxies the assets. Built here rather than assumed, so a bare
            // `npm run test:e2e` on a clean checkout still has something to install.
            command:
                "npm run build:plugins && npm run build:services && node scripts/serve-plugins.mjs --with-services",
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
            /**
             * The **built** shell, which is what `CLIENT_PORT` answers with everywhere else too —
             * `npm run dev` previews a watch build rather than running `vite dev`, because the
             * desktop app cannot cache a development server's shell and so cannot go offline against
             * one (`packages/client/vite.config.ts`).
             *
             * Built here rather than assumed, for the same reason the plugins above are: a bare
             * `npm run test:e2e` on a clean checkout has to have something to serve. `vite build`
             * directly, without the `vue-tsc` that `npm run -w @note/client build` runs first —
             * `npm run check` typechecks the whole repo a step earlier, and paying for it twice is a
             * minute of a run that has none to spare.
             */
            command: "npm run -w @note/client build:once && npm run dev:client",
            url: clientUrl,
            reuseExistingServer: !process.env.CI,
            timeout: 180_000
        },
        {
            // The render service. It holds a Chromium — launched on its first job, not here —
            // and without it an export would sit in the queue forever, which is not a failure any
            // assertion could tell apart from a slow one.
            command: "npm run dev:render",
            url: `http://127.0.0.1:${renderPort}/health`,
            reuseExistingServer: !process.env.CI,
            timeout: 60_000
        }
    ]
});
