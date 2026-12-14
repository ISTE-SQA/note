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
        // alone eats a second or two, so the default 5s timeout is too tight for the auth flow. It is
        // also headroom for load, not slowness: with several runs on the box at once, a test that
        // passes alone in well under a second can take more than 5s. The price is that a real hang
        // takes 30s to fail. `packages/server/vitest.config.ts` reuses all of this for runs started there.
        testTimeout: 30_000,
        hookTimeout: 30_000,
        /**
         * **One file at a time.**
         *
         * This was `true`, on the argument that a per-suite `const prefix = \`<suite>-${Date.now()}\``
         * makes sharing one Postgres safe. The prefixes do work, and the argument is still wrong,
         * because **not everything a suite touches is under its prefix**. Two kinds of state are not:
         *
         *  - **The instance's own singletons.** `containerTypes.ready()` is the registry of installed
         *    plugins — one list, for the instance — so `sharing.integration.test.ts` asserting which
         *    types carry credentials is reading a value another file is free to change while it does.
         *    `instance_settings` is a single row for the same reason. Neither can be namespaced by a
         *    suite, because neither belongs to one.
         *  - **The search index**, which is global by construction and is meant to be.
         *
         * What that produced was not a suite going red. It was **one failure per run, in a different
         * file each time**, in files the change under test never touched — the most expensive kind of
         * red there is, because every one of them has to be investigated before it can be dismissed,
         * and `npm run check` is this repo's only gate. Three consecutive runs on 2026-09-08 failed
         * `trash`, then `search` + `sharing`, then nothing twice serially.
         *
         * The wall clock is the price and it is worth paying. Within a file tests were already
         * ordered, and several depend on it.
         */
        fileParallelism: false
    }
});
