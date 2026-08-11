import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
    resolve: {
        // The client's own `@/` alias, repeated here because these tests run from the repo root and
        // never see `packages/client/vite.config.ts`. No other package uses the prefix.
        alias: [{ find: /^@\//, replacement: `${fileURLToPath(new URL("./packages/client/src", import.meta.url))}/` }]
    },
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
