import base from "../../vitest.config.ts";

/**
 * The repository's own test config, for a run started in this directory.
 *
 * Vitest looks for its config in the directory it is started from and nowhere above it, so
 * `npx vitest run test/x.test.ts` here used to run with **no config at all**: vitest's default 5 s
 * timeout, files in parallel, and the real Redis. Under load — several runs on the box at once —
 * integration tests that pass alone in well under a second then timed out at 5 s, and the suites
 * shared queues and the bus with each other, which is exactly what the root config is there to stop.
 *
 * So this is the root config and nothing else: the same timeouts, `REDIS_URL` and
 * `fileParallelism: false`, with `include` narrowed to this package. A run from the repository root
 * still uses the root config and never reads this file.
 */
export default { ...base, test: { ...base.test, include: ["test/**/*.test.ts"] } };
