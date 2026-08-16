import { fileURLToPath } from "node:url";
import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vitest/config";

export default defineConfig({
    /*
     * Single-file components, for the tests that reach code which imports one.
     *
     * Nothing here mounts an application — that is what the e2e suite is for — but a module can pull a
     * `.vue` in on the way to what is being tested: the markdown renderer imports its code block and
     * embed host, and without a transform the import is a syntax error rather than a test failure.
     */
    plugins: [vue()],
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
        /**
         * Files run in parallel, one worker per core.
         *
         * They share one Postgres, which is the reason this used to be off — but sharing a database
         * is not the same as colliding in it. Every integration suite already namespaces what it
         * makes behind a `const prefix = \`<suite>-${Date.now()}\`` and deletes by that prefix in its
         * `afterAll`, precisely so that a failed run leaves nothing for the next one to trip over. A
         * suite therefore cannot see, let alone delete, another suite's rows, and running them at the
         * same time asks nothing new of that invariant.
         *
         * Within a file, tests are still ordered — several of them depend on it, and a file is the
         * unit of isolation the prefixes are drawn around.
         */
        fileParallelism: true
    }
});
