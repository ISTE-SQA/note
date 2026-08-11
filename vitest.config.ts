import { defineConfig } from "vitest/config";

export default defineConfig({
    test: {
        include: ["packages/*/test/**/*.test.ts", "packages/plugins/*/test/**/*.test.ts"],
        environment: "node",
        // Integration tests talk to the real Postgres from infra/docker-compose.yaml. Argon2 hashing
        // alone eats a second or two, so the default 5s timeout is too tight for the auth flow.
        testTimeout: 30_000,
        hookTimeout: 30_000,
        // Suites share one database; running files in parallel would have them deleting each other's
        // rows. Within a file, tests are still ordered.
        fileParallelism: false
    }
});
