import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, type Config } from "../src/config.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { buildApp, type App } from "../src/http/app.js";

/**
 * The two budgets, and the thing that makes them two (ADR 0041, and `http/app.ts`).
 *
 * A limit is a statement about what a request costs. A `GET` here is a row out of this platform's own
 * database; the expensive operations are all `POST`, because each of them creates a job or a query.
 * One number over both meant the cheap half was throttled by a ceiling chosen for the expensive half,
 * and it showed: the desktop app's "Everything" walk asks four times per container, so ten thousand
 * containers took over an hour against six hundred a minute — almost all of it asleep.
 *
 * **Driven unauthenticated on purpose.** The limiter runs at `onRequest`, before anything has looked
 * at a credential, so these all answer `401` until they answer `429` — which is exactly the property
 * under test. It also means no fixtures: what is being checked is the limiter, not the routes.
 */

let app: App;
let db: Database;
let close: () => Promise<void>;

/** Small enough to exhaust in a test, and each is this schema's floor. */
const readLimit = 60;
const writeLimit = 30;

beforeAll(async () => {
    const config: Config = loadConfig({
        ...process.env,
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        AUTH_SECRET: "test-secret-that-is-long-enough-for-the-checks",
        API_READ_RATE_LIMIT: String(readLimit),
        API_RATE_LIMIT: String(writeLimit),
        DATABASE_URL: process.env.DATABASE_URL ?? "postgres://note:note@127.0.0.1:5432/note"
    } as NodeJS.ProcessEnv);
    const owned = createDatabase(config);
    db = owned.db;
    close = owned.close;
    app = await buildApp(config, { db });
});

afterAll(async () => {
    await app?.close();
    await close?.();
});

/** One caller, kept apart from the other tests' buckets: the key is the address. */
function as(address: string) {
    return {
        get: (url: string) => app.server.inject({ method: "GET", url, remoteAddress: address }),
        post: (url: string) => app.server.inject({ method: "POST", url, remoteAddress: address })
    };
}

describe("the API's rate limits", () => {
    it("gives a GET the read budget and a POST the write one", async () => {
        const caller = as("10.10.0.1");

        const read = await caller.get("/api/containers/roots");
        expect(read.headers["x-ratelimit-limit"]).toBe(String(readLimit));

        const write = await caller.post("/api/containers");
        expect(write.headers["x-ratelimit-limit"]).toBe(String(writeLimit));
    });

    /**
     * The bug this whole change is about, at the smallest scale that shows it.
     *
     * With the write budget over reads, the 31st read of a minute is refused — and a walk that has an
     * instance to copy makes tens of thousands of them.
     */
    it("lets a caller read far past the write budget", async () => {
        const caller = as("10.10.0.2");
        for (let i = 0; i < writeLimit + 5; i += 1) {
            const answer = await caller.get("/api/containers/roots");
            // 401, because nothing here is signed in. What matters is that it is not 429.
            expect(answer.statusCode).toBe(401);
        }
    });

    /**
     * **Two budgets have to be two buckets.**
     *
     * `max` is consulted per request against a count kept per key, so a shared key would mean a
     * caller who had legitimately made sixty reads then failed their next `POST` — sixty is over the
     * write budget of thirty. Reading a lot would lock you out of writing, which is a worse bug than
     * the one being fixed. This is the test that fails if somebody ever "simplifies" the class back
     * out of the key.
     */
    it("does not let reads spend the write budget", async () => {
        const caller = as("10.10.0.3");
        for (let i = 0; i < readLimit; i += 1) {
            await caller.get("/api/containers/roots");
        }
        // The read bucket is now full…
        expect((await caller.get("/api/containers/roots")).statusCode).toBe(429);
        // …and the write bucket has not been touched by any of it. `400` rather than `401` because
        // this POST carries no body and schema validation runs before the auth guard — what matters
        // is that the request reached the route at all instead of being refused by the limiter.
        expect((await caller.post("/api/containers")).statusCode).toBe(400);
    });

    /** It is still a ceiling. A runaway loop is what the limit is for, and it is caught. */
    it("refuses a caller who goes past the read budget, and says when to come back", async () => {
        const caller = as("10.10.0.4");
        for (let i = 0; i < readLimit; i += 1) {
            await caller.get("/api/containers/roots");
        }
        const refused = await caller.get("/api/containers/roots");
        expect(refused.statusCode).toBe(429);
        // The walk paces itself off these three, so a 429 has to carry them (see `WalkRequests.pace`).
        expect(refused.headers["x-ratelimit-limit"]).toBe(String(readLimit));
        expect(Number(refused.headers["x-ratelimit-reset"])).toBeGreaterThan(0);
        expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
    });

    /** Two callers are two buckets, so one copying an instance does not refuse anybody else. */
    it("keeps one caller's walk out of another caller's budget", async () => {
        const busy = as("10.10.0.5");
        const other = as("10.10.0.6");
        for (let i = 0; i < readLimit + 1; i += 1) {
            await busy.get("/api/containers/roots");
        }
        expect((await busy.get("/api/containers/roots")).statusCode).toBe(429);
        expect((await other.get("/api/containers/roots")).statusCode).toBe(401);
    });

    /** The probes decide whether this process gets restarted; they are never refused. */
    it("never rate-limits the health probes", async () => {
        const caller = as("10.10.0.7");
        for (let i = 0; i < readLimit + 5; i += 1) {
            expect((await caller.get("/api/health")).statusCode).toBe(200);
        }
    });
});
