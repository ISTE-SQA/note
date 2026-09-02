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
        /**
         * **No Redis, for the whole run.** Nothing listens on 6399, so `BullJobs.connect` and
         * `Bus.connect` both take their documented fallback: jobs run in this process and the
         * fan-out bus is local to it.
         *
         * That is not a convenience. A test file that reaches the real Redis shares two things with
         * every *other* file running at the same time, because the queue prefix is `note-test` for
         * all of them and the bus channel is one constant:
         *
         *  - **The queues.** `Jobs.idle()` — which is how a test waits for the work a request set
         *    off — counts `waiting + active + delayed` across the whole prefix, so with twenty
         *    workers it is counting nineteen other files' jobs and gives up at its 30s deadline
         *    instead of returning. The test that was waiting then fails on the 30s `testTimeout`,
         *    in a file the change under test never touched, and a different one each run. Worse,
         *    BullMQ hands a job to whichever process asks first, so a run enqueued by one file's app
         *    can be executed by another file's — against different in-memory state, publishing to
         *    sockets the test that started it is not holding.
         *  - **The bus.** Every app instance subscribes to the same channel and the only filter is
         *    the sender's own id, so one file's container changes arrive as another's. The pair of
         *    apps in `projection.integration.test.ts` exist precisely to be deaf to each other.
         *
         * Four suites already did this one at a time (`search`, `blobs`, `export`, `shell`); it
         * belongs to the runner rather than to whichever file was debugged last. A test that wants
         * the real queue can still override `REDIS_URL` in its own `loadConfig`.
         */
        env: { REDIS_URL: "redis://127.0.0.1:6399" },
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
