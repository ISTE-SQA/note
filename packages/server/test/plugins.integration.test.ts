import { sql } from "drizzle-orm";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import { loadConfig, type Config } from "../src/config.js";
import { AclService } from "../src/containers/acl.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { identities, plugins, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";
import { isContentHashed } from "@note/protocol";
import { staleAssetCooldownMs } from "../src/plugins/assets.js";

/**
 * The plugin registry, the asset proxy and service tokens against a real Postgres **and a real plugin
 * origin**: the fixture below is an actual `node:http` server on a real port. Stubbing `fetch` would
 * have proved that the code calls a function; a socket proves that it speaks HTTP, honours a size cap,
 * reads a content type off the wire and refuses a redirect.
 */
const prefix = `ptest-${Date.now()}`;
const password = "test-password-not-secret";
const pluginId = "dev.note.ptest";

let config: Config;
let app: App;
let db: Database;
let close: () => Promise<void>;
let origin: Server;
let originUrl: string;
let port = 0;

const admin = { id: uuidv7(), email: `${prefix}-admin@example.test`, token: "" };
const member = { id: uuidv7(), email: `${prefix}-member@example.test`, token: "" };

/** Bumped by a test to prove that the sweep picks up a rebuilt plugin. */
let fixtureVersion = "1.0.0";
/**
 * The entry the origin currently has, named by the manifest and served by the fixture — both from
 * this one variable, because that is what a rebuild is: the hash in the manifest and the file on
 * disk move together, and the registration left behind names neither.
 */
let fixtureEntry = "/assets/entry-a1b2c3d4.js";
/** Set by a test to make the fixture serve a manifest that does not validate. */
let fixtureManifest: () => unknown = () => ({
    id: pluginId,
    version: fixtureVersion,
    name: "Proxy test",
    icon: "puzzle",
    frontend: {
        entry: fixtureEntry,
        css: ["/assets/style.css"],
        assets: ["/assets/chunk-*"]
    },
    backend: { baseUrl: "http://127.0.0.1:1/service", events: ["container.changed"] },
    containerTypes: [
        {
            type: "ptest-note",
            name: "Test note",
            icon: "file",
            creatableIn: ["directory"],
            requiresConfiguration: false,
            // One with everything spelled out and one relying on the defaults, because the sidebar
            // draws both from this listing and a missing default is a menu item nobody can press.
            actions: [
                { id: "fetchAll", name: "Fetch everything", icon: "download", confirm: "Sure?" },
                { id: "refresh", name: "Check now", permission: "view" }
            ]
        }
    ]
});

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

async function createUser(user: { id: string; email: string }, role: "admin" | "member"): Promise<void> {
    await db.insert(users).values({
        id: user.id,
        email: user.email,
        displayName: user.email,
        role,
        passwordHash: await hashPassword(password)
    });
    await db.insert(identities).values({ id: uuidv7(), userId: user.id, provider: "local", subject: user.id });
}

async function login(user: { email: string }): Promise<string> {
    const response = await app.server.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { email: user.email, password }
    });
    expect(response.statusCode).toBe(200);
    return response.json().accessToken as string;
}

/** Installs (or reinstalls) the fixture plugin and returns its DTO. */
async function install(): Promise<Record<string, unknown>> {
    const response = await app.server.inject({
        method: "POST",
        url: "/api/plugins",
        headers: auth(admin.token),
        payload: { url: originUrl }
    });
    expect(response.statusCode).toBe(201);
    return response.json();
}

beforeAll(async () => {
    origin = createServer((request, response) => {
        const path = (request.url ?? "/").split("?")[0]!;
        const send = (status: number, type: string, body: string | Buffer) => {
            response.writeHead(status, { "content-type": type });
            response.end(body);
        };

        switch (path) {
            case "/plugin.json":
                return send(200, "application/json", JSON.stringify(fixtureManifest()));
            case fixtureEntry:
                return send(200, "application/javascript; charset=utf-8", "export const hello = 1;\n");
            case "/assets/style.css":
                return send(200, "text/css", ":host { color: red }");
            case "/assets/chunk-CqavDDau.js":
                return send(200, "application/javascript", "export const chunk = 1;\n");
            // Reachable on the origin but absent from the manifest: the proxy must not serve it.
            case "/assets/secret.js":
                return send(200, "application/javascript", "export const secret = 1;\n");
            case "/etc/passwd":
                return send(200, "text/plain", "root:x:0:0");
            default:
                return send(404, "text/plain", "not found");
        }
    });
    await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
    originUrl = `http://127.0.0.1:${(origin.address() as AddressInfo).port}`;

    config = loadConfig({
        ...process.env,
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        AUTH_SECRET: "test-secret-that-is-long-enough-for-the-checks",
        DATABASE_URL: process.env.DATABASE_URL ?? "postgres://note:note@127.0.0.1:5432/note",
        PLUGIN_BOOTSTRAP_URLS: "",
        // The clock is off so these tests drive the sweep themselves. Left on, a tick landing between
        // an arrangement and its assertion would adopt the manifest the test was about to check for.
        PLUGIN_AUTO_REFRESH_MS: "0",
        // A real store, so the bundle copy (ADR 0233) is exercised and not silently failing over.
        S3_ACCESS_KEY_ID: process.env.S3_ACCESS_KEY_ID ?? "noteaccess",
        S3_SECRET_ACCESS_KEY: process.env.S3_SECRET_ACCESS_KEY ?? "notesecret"
    } as NodeJS.ProcessEnv);

    const owned = createDatabase(config);
    db = owned.db;
    close = owned.close;
    app = await buildApp(config, { db });

    await createUser(admin, "admin");
    await createUser(member, "member");
    admin.token = await login(admin);
    member.token = await login(member);

    // A real listener, because `inject` cannot upgrade a connection.
    await app.server.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.server.address();
    port = typeof address === "object" && address ? address.port : 0;
});

afterAll(async () => {
    if (db) {
        const ids = sql`(select id from "user" where email like ${`${prefix}%`})`;
        await db.execute(sql`delete from container where owner_id in ${ids}`);
        await db.execute(sql`delete from session where user_id in ${ids}`);
        await db.execute(sql`delete from identity where user_id in ${ids}`);
        await db.execute(sql`delete from "user" where email like ${`${prefix}%`}`);
        await db.execute(sql`delete from plugin where id = ${pluginId}`);
    }
    await app?.close();
    await close?.();
    await new Promise<void>((resolve) => origin.close(() => resolve()));
});

describe("installing", () => {
    it("fetches, validates and stores a manifest from a real origin", async () => {
        const plugin = await install();
        expect(plugin.id).toBe(pluginId);
        expect(plugin.version).toBe("1.0.0");
        expect(plugin.enabled).toBe(true);
        expect(plugin.hasServiceToken).toBe(false);
        // The URL is stored normalised, without a trailing slash.
        expect(plugin.url).toBe(originUrl);

        const listed = await app.server.inject({ method: "GET", url: "/api/plugins", headers: auth(admin.token) });
        expect(listed.statusCode).toBe(200);
        expect(listed.json().map((row: { id: string }) => row.id)).toContain(pluginId);
    });

    it("keeps the administrative routes to administrators", async () => {
        expect((await app.server.inject({ method: "GET", url: "/api/plugins" })).statusCode).toBe(401);
        expect(
            (await app.server.inject({ method: "GET", url: "/api/plugins", headers: auth(member.token) })).statusCode
        ).toBe(403);
        expect(
            (
                await app.server.inject({
                    method: "POST",
                    url: "/api/plugins",
                    headers: auth(member.token),
                    payload: { url: originUrl }
                })
            ).statusCode
        ).toBe(403);
        expect(
            (
                await app.server.inject({
                    method: "POST",
                    url: `/api/plugins/${pluginId}/token`,
                    headers: auth(member.token)
                })
            ).statusCode
        ).toBe(403);
    });

    it("rejects a manifest that does not validate", async () => {
        const previous = fixtureManifest;
        fixtureManifest = () => ({ id: "NOT reverse dns", version: "", frontend: { entry: "../../escape.js" } });
        try {
            const response = await app.server.inject({
                method: "POST",
                url: "/api/plugins",
                headers: auth(admin.token),
                payload: { url: `${originUrl}/` }
            });
            expect(response.statusCode).toBe(400);
            expect(response.json().error.code).toBe("bad_request");
        } finally {
            fixtureManifest = previous;
        }
    });

    it("refuses an id that is already installed from a different URL", async () => {
        await install();
        // A second origin serving the same id: the registry must not let it take the id over. Only the
        // manifest, so that it reads as an unsigned plugin and not as a broken signature.
        const other = createServer((request, response) => {
            if (request.url !== "/plugin.json") {
                response.writeHead(404).end();
                return;
            }
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify(fixtureManifest()));
        });
        await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
        try {
            const response = await app.server.inject({
                method: "POST",
                url: "/api/plugins",
                headers: auth(admin.token),
                payload: { url: `http://127.0.0.1:${(other.address() as AddressInfo).port}` }
            });
            expect(response.statusCode).toBe(409);
        } finally {
            await new Promise<void>((resolve) => other.close(() => resolve()));
        }
    });

    it("moves an installation to a new URL only for plugins:sync, and keeps it disabled", async () => {
        await install();
        await app.server.pluginRegistry.setEnabled(pluginId, false);
        // The same build at a second address — what a plugin's own service is to the shared origin it
        // used to be served from (ADR 0233).
        const other = createServer((request, response) => {
            void fetch(`${originUrl}${request.url ?? "/"}`).then(async (upstream) => {
                response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "" });
                response.end(Buffer.from(await upstream.arrayBuffer()));
            });
        });
        await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
        const otherUrl = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
        try {
            const moved = await app.server.pluginRegistry.install(otherUrl, true, { move: true });
            expect(moved.url).toBe(otherUrl);
            expect(moved.enabled).toBe(false);
        } finally {
            await app.server.pluginRegistry.install(originUrl, true, { move: true });
            await app.server.pluginRegistry.setEnabled(pluginId, true);
            await new Promise<void>((resolve) => other.close(() => resolve()));
        }
    });

    it("refuses an origin that renames itself into a second identity", async () => {
        await install();
        const previous = fixtureManifest;
        fixtureManifest = () => ({ ...(previous() as object), id: "dev.note.ptest-renamed" });
        try {
            const response = await app.server.inject({
                method: "POST",
                url: "/api/plugins",
                headers: auth(admin.token),
                payload: { url: originUrl }
            });
            expect(response.statusCode).toBe(409);
        } finally {
            fixtureManifest = previous;
        }
    });

    /**
     * ADR 0102: nobody writes a version. A manifest built by something that did not stamp one is named
     * by a digest of itself, which moves whenever an entry's content hash does.
     */
    it("names a build that wrote no version by what it is, and renames it when it is rebuilt", async () => {
        const previous = fixtureManifest;
        fixtureManifest = () => {
            const manifest = { ...(previous() as Record<string, unknown>) };
            delete manifest.version;
            return manifest;
        };
        const entry = fixtureEntry;
        try {
            await install();
            const first = (await app.server.pluginRegistry.get(pluginId)).version;
            expect(first).toMatch(/^[0-9a-f]{16}$/);

            fixtureEntry = "/assets/entry-0badc0de.js";
            await app.server.pluginRegistry.syncFromOrigins("test");
            const second = (await app.server.pluginRegistry.get(pluginId)).version;
            expect(second).toMatch(/^[0-9a-f]{16}$/);
            expect(second).not.toBe(first);
        } finally {
            fixtureManifest = previous;
            fixtureEntry = entry;
            // Back to the manifest every other test expects to find installed.
            await install();
        }
    });

    it("has no route to refresh a plugin by hand", async () => {
        await install();
        const response = await app.server.inject({
            method: "POST",
            url: `/api/plugins/${pluginId}/refresh`,
            headers: auth(admin.token)
        });
        expect(response.statusCode).toBe(404);
    });
});

/**
 * A rebuild moves a plugin's content hashes, and the registration that names the old ones is what the
 * shell goes on asking for. Keeping the two in step was a manual `plugins:sync` — these are the tests
 * for it happening on its own.
 */
describe("keeping up with the origin", () => {
    // These assert on the fixture plugin rather than on how many plugins a sweep adopted. The suite
    // runs against the development database, where fourteen real plugins are installed and a watcher
    // may rebuild one at any moment — a count would be asserting on somebody else's build.

    it("adopts a rebuilt manifest with nobody asking it to", async () => {
        await install();
        fixtureEntry = "/assets/entry-99887766.js";
        fixtureVersion = "3.0.0";
        try {
            await app.server.pluginRegistry.syncFromOrigins("test");

            const plugin = await app.server.pluginRegistry.get(pluginId);
            expect(plugin.version).toBe("3.0.0");
            expect((plugin.manifest as { frontend: { entry: string } }).frontend.entry).toBe(fixtureEntry);
        } finally {
            fixtureEntry = "/assets/entry-a1b2c3d4.js";
            fixtureVersion = "1.0.0";
        }
    });

    /**
     * The one that matters most, and the one a sweep gets wrong by default. `refresh` writes
     * unconditionally, which is right for a button somebody pressed and catastrophic on a timer: an
     * `updatedAt` that moves every tick is a `pluginChanged` every tick, and every connected browser
     * tearing down its plugins and importing them again for no reason at all.
     */
    it("writes nothing at all when the origin has not moved", async () => {
        await install();
        const before = (await app.server.pluginRegistry.row(pluginId)).updatedAt;
        const changes: string[] = [];
        const previous = app.server.pluginRegistry.onChange;
        app.server.pluginRegistry.onChange = (event) => changes.push(event.pluginId);
        try {
            await app.server.pluginRegistry.syncFromOrigins("test");
            expect(changes).not.toContain(pluginId);
            expect((await app.server.pluginRegistry.row(pluginId)).updatedAt).toEqual(before);
        } finally {
            app.server.pluginRegistry.onChange = previous;
        }
    });

    it("keeps the installation it has when the origin answers with nonsense", async () => {
        await install();
        const previous = fixtureManifest;
        fixtureManifest = () => ({ id: pluginId, version: "not a manifest" });
        try {
            // No throw, and nothing adopted: an origin mid-restart must not cost a working plugin its
            // registration, and must not throw into an asset request that only wanted a file.
            await app.server.pluginRegistry.syncFromOrigins("test");
            expect((await app.server.pluginRegistry.get(pluginId)).version).toBe("1.0.0");
        } finally {
            fixtureManifest = previous;
        }
    });

    it("refuses an origin that has renamed itself", async () => {
        await install();
        const previous = fixtureManifest;
        const manifest = previous() as Record<string, unknown>;
        fixtureManifest = () => ({ ...manifest, id: "dev.note.somebodyelse", version: "9.9.9" });
        try {
            // Adopting this would strand every container the installed id created, so it needs an
            // administrator — the same refusal `install` and `refresh` make, on a path with no human.
            await app.server.pluginRegistry.syncFromOrigins("test");
            expect((await app.server.pluginRegistry.get(pluginId)).version).toBe("1.0.0");
        } finally {
            fixtureManifest = previous;
        }
    });

    it("serves a file the origin has deleted from the platform's copy", async () => {
        await install();
        const stale = fixtureEntry;
        fixtureEntry = "/assets/entry-66554433.js";
        try {
            // What an upgrade looks like to a browser that loaded the old entry, and to every browser
            // while a plugin's backend is between two pods: the origin no longer has the file.
            const response = await app.server.inject({ method: "GET", url: `/api/plugins/${pluginId}/assets${stale}` });
            expect(response.statusCode).toBe(200);
            expect(response.body).toBe("export const hello = 1;\n");
            expect(response.headers["cache-control"]).toContain("immutable");
        } finally {
            fixtureEntry = stale;
        }
    });

    it("keeps the generation before the one it adopts, and drops the one before that", async () => {
        await install();
        const copy = app.server.pluginRegistry.bundleCopy!;
        const first = fixtureEntry;
        try {
            for (const [entry, version] of [
                ["/assets/entry-11223344.js", "4.0.0"],
                ["/assets/entry-22334455.js", "5.0.0"]
            ] as const) {
                fixtureEntry = entry;
                fixtureVersion = version;
                await app.server.pluginRegistry.syncFromOrigins("test");
            }
            const held = async (path: string) => {
                const asset = await copy.open(pluginId, path);
                asset?.body.destroy();
                return asset !== undefined;
            };
            expect(await held(first)).toBe(false);
            expect(await held("/assets/entry-11223344.js")).toBe(true);
            expect(await held("/assets/entry-22334455.js")).toBe(true);
        } finally {
            fixtureEntry = first;
            fixtureVersion = "1.0.0";
            await app.server.pluginRegistry.syncFromOrigins("test");
        }
    });

    /**
     * The reactive half, for an installation the copy does not hold — a store that was down when the
     * build was adopted. The platform proxies every asset request, so a 404 for a file its own manifest
     * named is proof that the registration is older than the build.
     */
    it("re-reads the manifest when it serves a 404 for an asset it promised", async () => {
        await install();
        const stale = fixtureEntry;
        fixtureEntry = "/assets/entry-55443322.js";
        const copy = app.server.pluginRegistry.bundleCopy;
        app.server.pluginRegistry.bundleCopy = undefined;
        try {
            // The cooldown is registry state, and the tests above this one have just swept. Without
            // waiting it out, whether the proxy's trigger fires depends on how fast they ran — which
            // is what made this test fail four runs in five and pass alone.
            await new Promise((resolve) => setTimeout(resolve, staleAssetCooldownMs + 200));

            // What the shell does after a rebuild: ask for the entry the manifest gave it, which the
            // origin has since deleted.
            const response = await app.server.inject({ method: "GET", url: `/api/plugins/${pluginId}/assets${stale}` });
            expect(response.statusCode).toBe(404);

            // The sweep is deliberately not awaited by the proxy — this request was always going to be
            // a 404 — so the effect lands just behind the response.
            await expect
                .poll(
                    async () =>
                        ((await app.server.pluginRegistry.get(pluginId)).manifest as { frontend: { entry: string } })
                            .frontend.entry,
                    { timeout: 5_000 }
                )
                .toBe(fixtureEntry);
        } finally {
            fixtureEntry = stale;
            app.server.pluginRegistry.bundleCopy = copy;
        }
    });
});

describe("the runtime view", () => {
    it("rewrites asset paths to the proxy and hides disabled plugins", async () => {
        await install();

        const enabled = await app.server.inject({
            method: "GET",
            url: "/api/plugins/runtime",
            headers: auth(member.token)
        });
        expect(enabled.statusCode).toBe(200);
        const runtime = enabled.json().find((row: { id: string }) => row.id === pluginId);
        expect(runtime.entry).toBe(`/api/plugins/${pluginId}/assets/assets/entry-a1b2c3d4.js`);
        expect(runtime.css).toEqual([`/api/plugins/${pluginId}/assets/assets/style.css`]);
        expect(runtime.containerTypes.map((type: { type: string }) => type.type)).toEqual(["ptest-note"]);

        const disabled = await app.server.inject({
            method: "PATCH",
            url: `/api/plugins/${pluginId}`,
            headers: auth(admin.token),
            payload: { enabled: false }
        });
        expect(disabled.statusCode).toBe(200);
        expect(disabled.json().enabled).toBe(false);

        const after = await app.server.inject({
            method: "GET",
            url: "/api/plugins/runtime",
            headers: auth(member.token)
        });
        expect(after.json().map((row: { id: string }) => row.id)).not.toContain(pluginId);

        await app.server.inject({
            method: "PATCH",
            url: `/api/plugins/${pluginId}`,
            headers: auth(admin.token),
            payload: { enabled: true, settings: { greeting: "hi" } }
        });
        const settings = await app.server.inject({
            method: "GET",
            url: "/api/plugins/runtime",
            headers: auth(member.token)
        });
        expect(settings.json().find((row: { id: string }) => row.id === pluginId).settings).toEqual({
            greeting: "hi"
        });
    });

    it("derives the registry version from the newest row rather than storing a counter", async () => {
        await install();
        const version = await app.server.pluginRegistry.registryVersion();
        const [row] = await db
            .select()
            .from(plugins)
            .where(sql`${plugins.id} = ${pluginId}`);
        // In milliseconds: two adoptions inside one second must not announce one number (ADR 0102).
        expect(version).toBe(row!.updatedAt.getTime());

        // And it moves when the registry does.
        await new Promise((resolve) => setTimeout(resolve, 5));
        await app.server.pluginRegistry.setSettings(pluginId, { touched: true });
        expect(await app.server.pluginRegistry.registryVersion()).toBeGreaterThan(version);
    });
});

/**
 * What each bundle is made of, which is the question a cache asks *instead of* asking about its
 * files one at a time (ADR 0102).
 */
describe("the bundle listing", () => {
    it("answers a member, and names no files until it is asked to", async () => {
        await install();

        // A member, deliberately: the desktop copy asked `GET /api/plugins` for this until 1.0.0,
        // which is administrative, so on anybody else's machine no plugin code was ever copied.
        const answer = await app.server.inject({
            method: "GET",
            url: "/api/plugins/bundles",
            headers: auth(member.token)
        });
        expect(answer.statusCode).toBe(200);
        const bundle = answer.json().find((row: { id: string }) => row.id === pluginId);
        expect(bundle.fingerprint).toMatch(/^[0-9a-f]{16}$/);
        // The whole point: fifteen fingerprints, and not a thousand paths.
        expect(bundle.files).toBeUndefined();
        // The fixture names an `assets` prefix rather than a file list, which is a bundle nothing can
        // promise the whole of — said out loud rather than rounded away.
        expect(bundle.declared).toBe(false);
    });

    it("names the files of the plugins the caller asked about, and of no others", async () => {
        await install();

        const answer = await app.server.inject({
            method: "GET",
            url: `/api/plugins/bundles?files=${encodeURIComponent(pluginId)}`,
            headers: auth(member.token)
        });
        expect(answer.statusCode).toBe(200);
        const rows = answer.json() as { id: string; files?: string[] }[];
        expect(rows.find((row) => row.id === pluginId)!.files).toEqual([
            `/api/plugins/${pluginId}/assets/assets/entry-a1b2c3d4.js`,
            `/api/plugins/${pluginId}/assets/assets/style.css`
        ]);
        // Every other installed plugin is in the answer, and none of them carries a file list.
        expect(rows.filter((row) => row.id !== pluginId).every((row) => row.files === undefined)).toBe(true);
    });

    /**
     * The property the desktop copy rests on, from both sides: the fingerprint follows what the
     * bundle is made of and nothing else. A rebuild moves it — the paths are content-hashed — and a
     * settings change, which moves the registry version and wakes every cache up, does not.
     */
    it("moves with a rebuild and stands still for anything else", async () => {
        await install();
        const fingerprint = async (): Promise<string> => {
            const answer = await app.server.inject({
                method: "GET",
                url: "/api/plugins/bundles",
                headers: auth(member.token)
            });
            return answer.json().find((row: { id: string }) => row.id === pluginId).fingerprint as string;
        };

        const before = await fingerprint();
        await app.server.pluginRegistry.setSettings(pluginId, { touched: true });
        expect(await fingerprint()).toBe(before);

        fixtureEntry = "/assets/entry-55554444.js";
        try {
            await app.server.pluginRegistry.syncFromOrigins("test");
            expect(await fingerprint()).not.toBe(before);
        } finally {
            fixtureEntry = "/assets/entry-a1b2c3d4.js";
            await app.server.pluginRegistry.syncFromOrigins("test");
        }
    });
});

describe("the asset proxy", () => {
    beforeAll(async () => {
        await install();
    });

    it("serves an allowlisted, content-hashed asset as immutable", async () => {
        const response = await app.server.inject({
            method: "GET",
            url: `/api/plugins/${pluginId}/assets/assets/entry-a1b2c3d4.js`
        });
        expect(response.statusCode).toBe(200);
        expect(response.body).toContain("export const hello");
        expect(response.headers["content-type"]).toBe("application/javascript");
        expect(response.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
        expect(response.headers["x-content-type-options"]).toBe("nosniff");
        // The sandbox (ADR 0225) loads bundles from an opaque origin, which helmet's `same-site` refuses.
        expect(response.headers["cross-origin-resource-policy"]).toBe("cross-origin");
    });

    it("keeps `same-site` on everything that is not a plugin asset", async () => {
        const response = await app.server.inject({ method: "GET", url: "/api/plugins/runtime" });
        expect(response.headers["cross-origin-resource-policy"]).toBe("same-site");
    });

    it("needs no credentials at all — an ESM import cannot carry any", async () => {
        const response = await app.server.inject({
            method: "GET",
            url: `/api/plugins/${pluginId}/assets/assets/style.css`
        });
        expect(response.statusCode).toBe(200);
        // Not content-hashed, so it must revalidate rather than being pinned for a year.
        expect(response.headers["cache-control"]).toBe("no-cache");
    });

    it("matches a trailing * in the manifest's asset list by prefix", async () => {
        const response = await app.server.inject({
            method: "GET",
            url: `/api/plugins/${pluginId}/assets/assets/chunk-CqavDDau.js`
        });
        expect(response.statusCode).toBe(200);
        // Rollup's base64url hash, which is what Vite actually emits — a hex-only rule would send
        // every real plugin asset back with `no-cache` and quietly delete the caching story.
        expect(response.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    });

    it("recognises the hash shapes bundlers emit, and not ordinary kebab-case names", () => {
        for (const hashed of [
            "/assets/index-CR2CvKS3.js",
            "/assets/style-CcjeI9_V.css",
            "/assets/entry-a1b2c3d4.js",
            "/assets/worker-DEADBEEF.js"
        ]) {
            expect(isContentHashed(hashed)).toBe(true);
        }
        for (const plain of ["/assets/style.css", "/assets/button-component.js", "/assets/a-b.js", "/plugin.json"]) {
            expect(isContentHashed(plain)).toBe(false);
        }
    });

    it("404s a path the manifest does not allowlist, even though the origin serves it", async () => {
        const response = await app.server.inject({
            method: "GET",
            url: `/api/plugins/${pluginId}/assets/assets/secret.js`
        });
        expect(response.statusCode).toBe(404);
    });

    it("404s traversal, however it is spelled", async () => {
        for (const suffix of ["assets/../../etc/passwd", "assets/..%2f..%2fetc%2fpasswd", "/example.com/x.js"]) {
            const response = await app.server.inject({
                method: "GET",
                url: `/api/plugins/${pluginId}/assets/${suffix}`
            });
            expect([404, 400]).toContain(response.statusCode);
        }
    });

    it("404s a disabled plugin and an unknown one alike", async () => {
        await app.server.inject({
            method: "PATCH",
            url: `/api/plugins/${pluginId}`,
            headers: auth(admin.token),
            payload: { enabled: false }
        });
        const disabled = await app.server.inject({
            method: "GET",
            url: `/api/plugins/${pluginId}/assets/assets/entry-a1b2c3d4.js`
        });
        expect(disabled.statusCode).toBe(404);

        const unknown = await app.server.inject({
            method: "GET",
            url: "/api/plugins/dev.note.nope/assets/assets/entry-a1b2c3d4.js"
        });
        expect(unknown.statusCode).toBe(404);

        await app.server.inject({
            method: "PATCH",
            url: `/api/plugins/${pluginId}`,
            headers: auth(admin.token),
            payload: { enabled: true }
        });
    });
});

describe("service tokens", () => {
    it("issues a token once and resolves it back to the plugin's identity", async () => {
        await install();
        const issued = await app.server.inject({
            method: "POST",
            url: `/api/plugins/${pluginId}/token`,
            headers: auth(admin.token)
        });
        expect(issued.statusCode).toBe(201);
        const token = issued.json().token as string;
        expect(token.startsWith("note_svc_")).toBe(true);

        // Only the hash is stored: the token itself must not be recoverable from the table.
        const [row] = await db
            .select()
            .from(plugins)
            .where(sql`${plugins.id} = ${pluginId}`);
        expect(row!.serviceTokenHash).toBeTruthy();
        expect(row!.serviceTokenHash).not.toBe(token);

        const me = await app.server.inject({ method: "GET", url: "/api/plugins/me", headers: auth(token) });
        expect(me.statusCode).toBe(200);
        expect(me.json()).toEqual({ pluginId, containerTypes: ["ptest-note"] });

        const listed = await app.server.inject({ method: "GET", url: "/api/plugins", headers: auth(admin.token) });
        expect(listed.json().find((p: { id: string }) => p.id === pluginId).hasServiceToken).toBe(true);
    });

    it("refuses a token that is not one of ours, and a user's access token", async () => {
        for (const token of ["note_svc_nonsense", member.token, "garbage"]) {
            const response = await app.server.inject({
                method: "GET",
                url: "/api/plugins/me",
                headers: auth(token)
            });
            expect(response.statusCode).toBe(401);
        }
        expect((await app.server.inject({ method: "GET", url: "/api/plugins/me" })).statusCode).toBe(401);
    });

    it("scopes a service to the container types its manifest declares, and to nothing else", async () => {
        await install();
        const issued = await app.server.inject({
            method: "POST",
            url: `/api/plugins/${pluginId}/token`,
            headers: auth(admin.token)
        });
        const service = (await app.server.pluginRegistry.authenticateService(issued.json().token as string))!;
        expect(service.pluginId).toBe(pluginId);

        // A directory belongs to the platform, not to this plugin: the ACL must refuse it outright,
        // and refuse it as "no such container" rather than as a permission error.
        const acl = new AclService(db);
        const containers = app.server.containerService;
        const root = await containers.ensureUserRoot(member.id);
        const directory = await containers.create(member.id, {
            type: "directory",
            parentId: root.id,
            title: "Not yours",
            icon: null,
            config: null
        });

        expect(await acl.resolveService(service, directory.id)).toBeUndefined();
        await expect(acl.requireService(service, directory.id)).rejects.toThrow(/No such container/);

        // The same container, once its type is one the service owns, is reachable.
        await db.execute(sql`update container set type = 'ptest-note' where id = ${directory.id}`);
        expect(await acl.resolveService(service, directory.id)).toBe("edit");
    });
});

describe("the container-type registry", () => {
    it("merges an installed plugin's types with the built-in floor", async () => {
        await install();
        const response = await app.server.inject({
            method: "GET",
            url: "/api/container-types",
            headers: auth(member.token)
        });
        expect(response.statusCode).toBe(200);
        const types = response.json().map((type: { type: string }) => type.type);
        // The built-in directory survives a plugin being installed; the plugin's type joins it.
        expect(types).toContain("directory");
        expect(types).toContain("ptest-note");
        const declared = response.json().find((type: { type: string }) => type.type === "ptest-note");
        expect(declared.pluginId).toBe(pluginId);
        // A manifest that says nothing about it is not structural: a plugin has to opt a type out of
        // having a view, and the fixture's manifest — written before the field existed — does not.
        expect(declared.structural).toBe(false);
    });

    it("passes a type's declared actions through to the listing the sidebar draws its menu from", async () => {
        await install();
        const response = await app.server.inject({
            method: "GET",
            url: "/api/container-types",
            headers: auth(member.token)
        });
        const declared = response.json().find((type: { type: string }) => type.type === "ptest-note");
        expect(declared.actions).toEqual([
            {
                id: "fetchAll",
                name: "Fetch everything",
                icon: "download",
                confirm: "Sure?",
                // The default, applied by the manifest schema: an action that does not say what it
                // needs needs `edit`, which is the level everything expensive is behind.
                permission: "edit"
            },
            // And the other way round: an action that names its permission but not its icon gets the
            // fallback glyph rather than an empty square in the menu.
            { id: "refresh", name: "Check now", icon: "play", permission: "view" }
        ]);
    });

    it("gives a type that declares no actions an empty list rather than nothing at all", async () => {
        await install();
        const response = await app.server.inject({
            method: "GET",
            url: "/api/container-types",
            headers: auth(member.token)
        });
        const builtIn = response.json().find((type: { type: string }) => type.type === "directory");
        expect(builtIn.actions).toEqual([]);
    });

    it("drops a plugin's types again when it is disabled", async () => {
        await install();
        await app.server.inject({
            method: "PATCH",
            url: `/api/plugins/${pluginId}`,
            headers: auth(admin.token),
            payload: { enabled: false }
        });
        const response = await app.server.inject({
            method: "GET",
            url: "/api/container-types",
            headers: auth(member.token)
        });
        expect(response.json().map((type: { type: string }) => type.type)).not.toContain("ptest-note");
        expect(response.json().map((type: { type: string }) => type.type)).toContain("directory");
    });
});

describe("the plugin service socket", () => {
    /** Opens a socket and sends `serviceHello`. Resolves as soon as the socket is open, not welcomed. */
    async function connectService(token: string) {
        const socket = new WebSocket(`ws://127.0.0.1:${port}/api/ws`);
        const frames: any[] = [];
        let onClosed: (code: number) => void = () => {};
        const closed = new Promise<number>((resolve) => {
            onClosed = resolve;
        });

        socket.addEventListener("close", (event) => onClosed(event.code));
        socket.addEventListener("message", (event) => {
            if (typeof event.data === "string") {
                frames.push(JSON.parse(event.data));
            }
        });
        await new Promise<void>((resolve, reject) => {
            socket.addEventListener("open", () => resolve());
            socket.addEventListener("error", () => reject(new Error("socket error")));
            setTimeout(() => reject(new Error("connect timed out")), 5000);
        });
        socket.send(
            JSON.stringify({ channel: "system", type: "serviceHello", serviceToken: token, clientId: "svc-test-01" })
        );

        return {
            frames,
            closed,
            send: (message: unknown) => socket.send(JSON.stringify(message)),
            close: () => socket.close(),
            async waitFor(predicate: (frame: any) => boolean, label: string) {
                const deadline = Date.now() + 5000;
                for (;;) {
                    const found = frames.find(predicate);
                    if (found) {
                        return found;
                    }
                    if (Date.now() > deadline) {
                        throw new Error(`timed out waiting for ${label}: ${JSON.stringify(frames)}`);
                    }
                    await new Promise((resolve) => setTimeout(resolve, 20));
                }
            }
        };
    }

    async function serviceToken(): Promise<string> {
        await install();
        const issued = await app.server.inject({
            method: "POST",
            url: `/api/plugins/${pluginId}/token`,
            headers: auth(admin.token)
        });
        return issued.json().token as string;
    }

    it("welcomes a service, answers its pings, and pushes only the types it owns", async () => {
        const service = await connectService(await serviceToken());
        try {
            const welcome = await service.waitFor((frame) => frame.type === "serviceWelcome", "serviceWelcome");
            expect(welcome.pluginId).toBe(pluginId);
            expect(welcome.containerTypes).toEqual(["ptest-note"]);

            // The SDK heartbeats with ping and treats an error frame as fatal.
            service.send({ channel: "system", type: "ping" });
            await service.waitFor((frame) => frame.type === "pong", "pong");

            const containers = app.server.containerService;
            const root = await containers.ensureUserRoot(member.id);
            const owned = await containers.create(member.id, {
                type: "ptest-note",
                parentId: root.id,
                title: "Owned by the plugin",
                icon: null,
                config: null
            });
            const changed = await service.waitFor(
                (frame) => frame.type === "containerChanged" && frame.containerId === owned.id,
                "containerChanged for an owned type"
            );
            expect(changed.change).toBe("created");

            // A directory is not one of this plugin's types, so it must never reach the socket.
            const foreign = await containers.create(member.id, {
                type: "directory",
                parentId: root.id,
                title: "None of its business",
                icon: null,
                config: null
            });
            await service.waitFor((frame) => frame.type === "pong", "the earlier pong");
            await new Promise((resolve) => setTimeout(resolve, 250));
            expect(service.frames.some((frame) => frame.containerId === foreign.id)).toBe(false);

            // And it is not a user: nothing on the user channels is accepted.
            service.send({ channel: "sync", type: "subscribe", containerId: foreign.id });
            const refused = await service.waitFor((frame) => frame.type === "error", "an error frame");
            expect(refused.code).toBe("forbidden");
        } finally {
            service.close();
        }
    });

    it("closes a bad service token with 4002 rather than leaving it to retry forever", async () => {
        const service = await connectService("note_svc_definitely-not-a-real-token");
        expect(await service.closed).toBe(4002);
    });
});

describe("uninstalling", () => {
    it("removes the plugin and stops serving its assets", async () => {
        await install();
        const removed = await app.server.inject({
            method: "DELETE",
            url: `/api/plugins/${pluginId}`,
            headers: auth(admin.token)
        });
        expect(removed.statusCode).toBe(204);

        const gone = await app.server.inject({ method: "GET", url: "/api/plugins", headers: auth(admin.token) });
        expect(gone.json().map((row: { id: string }) => row.id)).not.toContain(pluginId);

        const asset = await app.server.inject({
            method: "GET",
            url: `/api/plugins/${pluginId}/assets/assets/entry-a1b2c3d4.js`
        });
        expect(asset.statusCode).toBe(404);
        // And its copy is gone from the store, not merely unreachable.
        expect(await app.server.pluginRegistry.bundleCopy!.open(pluginId, "/assets/entry-a1b2c3d4.js")).toBeUndefined();
    });
});
