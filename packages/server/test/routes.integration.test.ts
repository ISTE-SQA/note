import { routes as catalogue, type Actor, type RouteName } from "@note/protocol";
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { loadConfig, type Config } from "../src/config.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { buildApp, type App } from "../src/http/app.js";

/**
 * The catalogue describes the platform, and this is what stops it describing a platform we no longer
 * have (ADR 0107).
 *
 * ADR 0107 chose to **describe** the routes rather than generate them: the server keeps registering
 * its own, with its own schemas, and `@note/protocol` says what they are. That trade is only sound
 * with this test under it — a description nothing checks is a comment, and a comment is what the
 * agreement between the shell, the copy and the platform has been made of until now, at a cost of
 * three shipped bugs.
 *
 * So: same set, same methods, same guards. A route added to the server fails here until it is
 * described, and a described route that no longer exists fails here until it is removed — and the
 * failure names it, because "the catalogue is out of date" is not something anyone can act on.
 *
 * The guards are read off the real Fastify instance rather than off the source, because what a route
 * is *registered* with is the only thing that decides what it answers. A `preHandler` in a file is a
 * claim about a route; this is the route.
 */

let app: App;
let db: Database;
let close: () => Promise<void>;

/** Every route Fastify actually has, by `METHOD pattern`, with the guards it was registered with. */
const registered = new Map<string, { preHandlers: unknown[] }>();

beforeAll(async () => {
    const config: Config = loadConfig({
        ...process.env,
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        AUTH_SECRET: "test-secret-that-is-long-enough-for-the-checks",
        DATABASE_URL: process.env.DATABASE_URL ?? "postgres://note:note@127.0.0.1:5432/note"
    } as NodeJS.ProcessEnv);
    const owned = createDatabase(config);
    db = owned.db;
    close = owned.close;
    app = await buildApp(config, {
        db,
        // Registered before the routes are, which is the only moment Fastify offers this.
        onRoute: (route) => {
            if (!route.url.startsWith("/api/")) {
                return;
            }
            const methods = Array.isArray(route.method) ? route.method : [route.method];
            // `onRequest` too: the render callbacks are guarded there, before their bodies are read.
            const handlers = ([] as unknown[]).concat(route.onRequest ?? [], route.preHandler ?? []);
            for (const method of methods) {
                // HEAD is Fastify's own, added beside every GET. Nothing calls it deliberately.
                if (method === "HEAD") {
                    continue;
                }
                registered.set(`${method} ${route.url}`, { preHandlers: handlers });
            }
        }
    });
});

afterAll(async () => {
    await app?.close();
    await close?.();
});

/**
 * Which `Actor` a route's guards mean — **by function identity**, not by name.
 *
 * The guards are installed with `app.decorate("requireUser", async function (…) {…})`, and an
 * unnamed function expression has an empty `name` however it is decorated. Matching on names
 * therefore said "unknown" for all 58 routes that take a user, which is a test agreeing with
 * everything. Identity is the thing that is actually true: the function on the route is the same
 * object as the one on the instance.
 *
 * A route may carry several preHandlers — a rate limit, a body check — and only one of them is a
 * credential, so this looks for the one it recognises rather than assuming position.
 */
function actorOf(preHandlers: unknown[], guards: Map<unknown, Actor>): Actor | "unknown" {
    for (const handler of preHandlers) {
        const known = guards.get(handler);
        if (known) {
            return known;
        }
        // `requireRenderService` is a local `const` in `exports/routes.ts` rather than a decoration,
        // so it never reaches the instance — but a const arrow does carry its name.
        if ((handler as { name?: string }).name === "requireRenderService") {
            return "renderService";
        }
    }
    // `requireTokenScope` is a factory and its result belongs to no one; the two routes that use it
    // are pinned by name below.
    return preHandlers.length > 0 ? "unknown" : "public";
}

const key = (name: RouteName): string => `${catalogue[name].method} ${catalogue[name].pattern}`;

describe("the route catalogue", () => {
    it("describes every route the platform serves, and no others", () => {
        const described = new Set(Object.keys(catalogue).map((name) => key(name as RouteName)));
        const actual = new Set(registered.keys());

        const undescribed = [...actual].filter((route) => !described.has(route)).sort();
        const stale = [...described].filter((route) => !actual.has(route)).sort();

        // Named rather than counted: a diff of two numbers is not something anybody can act on.
        expect({ undescribed, stale }).toEqual({ undescribed: [], stale: [] });
    });

    it("agrees with each route about which credential it takes", () => {
        const instance = app.server as unknown as Record<string, unknown>;
        const guards = new Map<unknown, Actor>([
            [instance.requireUserOrService, "userOrService"],
            [instance.requirePluginService, "service"],
            [instance.requireAdmin, "admin"],
            [instance.requireUser, "user"]
        ]);
        /** The routes whose guard is made by a factory, so identity can name no one. */
        const byFactory = new Set<RouteName>(["desktopReleasesCreate", "desktopReleaseArtifactSet"]);

        const wrong: { route: string; catalogue: Actor; registered: string }[] = [];
        for (const name of Object.keys(catalogue) as RouteName[]) {
            const route = registered.get(key(name));
            if (!route) {
                continue; // The test above owns that failure and says it better.
            }
            const actual = actorOf(route.preHandlers, guards);
            if (actual === "unknown") {
                // Not skipped quietly: if a second factory guard appears, this says so.
                expect(byFactory, `${key(name)} has a guard nothing can identify`).toContain(name);
                expect(catalogue[name].actor).toBe("releaseToken");
                continue;
            }
            if (actual !== catalogue[name].actor) {
                wrong.push({ route: key(name), catalogue: catalogue[name].actor, registered: actual });
            }
        }
        expect(wrong).toEqual([]);
    });

    /**
     * The property the copy depends on. `LocalStore` is keyed by `pathname + search`, so a pattern
     * that two names could produce is a row two questions could be filed under.
     */
    it("gives every route one name", () => {
        const seen = new Map<string, string>();
        for (const name of Object.keys(catalogue) as RouteName[]) {
            const existing = seen.get(key(name));
            expect(existing, `${key(name)} is both ${existing} and ${name}`).toBeUndefined();
            seen.set(key(name), name);
        }
    });
});
