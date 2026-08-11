import { defineConfig, devices } from "@playwright/test";

/**
 * End-to-end tests run against the real stack: the real Fastify server, the real Postgres, the real
 * Vite dev server. Mocking the API here would test the mock — the whole point of this layer is to
 * catch the wiring that unit tests cannot see (cookie flags, the proxy, the router guard, reloads).
 *
 * Postgres must be up (`docker compose -f infra/docker-compose.yaml up -d`) and migrated. The suite
 * seeds its own accounts through the API, so it never depends on a particular database state.
 */
const clientUrl = "http://127.0.0.1:4242";

export default defineConfig({
    testDir: "./e2e",
    fullyParallel: false,
    workers: 1,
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
            url: "http://127.0.0.1:4310/",
            reuseExistingServer: !process.env.CI,
            timeout: 120_000
        },
        {
            command: "npm run dev:server",
            url: "http://127.0.0.1:8080/api/health",
            reuseExistingServer: !process.env.CI,
            timeout: 60_000
        },
        {
            command: "npm run dev:client",
            url: clientUrl,
            reuseExistingServer: !process.env.CI,
            timeout: 60_000
        }
    ]
});
