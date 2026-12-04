import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { buildApp, type App } from "../src/http/app.js";
import { fingerprintOfPem } from "../src/plugins/signature.js";

/**
 * A plugin's signature against a real Postgres, a real object store and a real origin (ADR 0233):
 * installing pins the key, an update must keep it and move forward in time, a signed installation
 * never goes unsigned, the copy holds only bytes the publisher signed, and the proxy serves a signed
 * plugin from the copy and nowhere else.
 */
const pluginId = "dev.note.signtest";

let app: App;
let db: Database;
let close: () => Promise<void>;
let origin: Server;
let originUrl: string;

const publisher = generateKeyPairSync("ed25519");
const stranger = generateKeyPairSync("ed25519");

/** What the fixture origin serves. Each test arranges it and `afterEach` puts it back. */
interface Fixture {
    entry: string;
    entryBody: string;
    key: KeyObject | undefined;
    signedAt: string;
    /** Served instead of the entry's real bytes, after signing: a service changing what it serves. */
    swappedBody?: string;
}
const initial: Fixture = {
    entry: "/assets/entry-Ab12Cd34.js",
    entryBody: "export const v = 1;\n",
    key: publisher.privateKey,
    signedAt: "2026-12-03T10:00:00.000Z"
};
let fixture: Fixture = { ...initial };

const sha256 = (data: string) => createHash("sha256").update(data).digest("hex");

function manifestText(): string {
    return JSON.stringify({
        id: pluginId,
        name: "Signing test",
        icon: "puzzle",
        frontend: { entry: fixture.entry, css: [], assets: ["/assets/*"], files: [fixture.entry] },
        containerTypes: []
    });
}

function signatureText(): string {
    const statement = JSON.stringify({
        format: "note-plugin-signature/1",
        id: pluginId,
        manifest: sha256(manifestText()),
        files: { [fixture.entry]: sha256(fixture.entryBody) },
        signedAt: fixture.signedAt
    });
    const key = fixture.key!;
    const publicKey = (key === publisher.privateKey ? publisher.publicKey : stranger.publicKey)
        .export({ type: "spki", format: "der" })
        .toString("base64");
    return JSON.stringify({
        statement,
        publicKey,
        signature: sign(null, Buffer.from(statement), key).toString("base64")
    });
}

beforeAll(async () => {
    origin = createServer((request, response) => {
        const path = (request.url ?? "/").split("?")[0]!;
        const send = (status: number, type: string, body: string) => {
            response.writeHead(status, { "content-type": type });
            response.end(body);
        };
        if (path === "/plugin.json") {
            return send(200, "application/json", manifestText());
        }
        if (path === "/plugin.sig.json") {
            return fixture.key ? send(200, "application/json", signatureText()) : send(404, "text/plain", "no");
        }
        if (path === fixture.entry) {
            return send(200, "text/javascript", fixture.swappedBody ?? fixture.entryBody);
        }
        return send(404, "text/plain", "not found");
    });
    await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
    originUrl = `http://127.0.0.1:${(origin.address() as AddressInfo).port}`;

    const config = loadConfig({
        ...process.env,
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        AUTH_SECRET: "test-secret-that-is-long-enough-for-the-checks",
        DATABASE_URL: process.env.DATABASE_URL ?? "postgres://note:note@127.0.0.1:5432/note",
        PLUGIN_BOOTSTRAP_URLS: "",
        PLUGIN_AUTO_REFRESH_MS: "0",
        S3_ACCESS_KEY_ID: process.env.S3_ACCESS_KEY_ID ?? "noteaccess",
        S3_SECRET_ACCESS_KEY: process.env.S3_SECRET_ACCESS_KEY ?? "notesecret"
    } as NodeJS.ProcessEnv);
    const owned = createDatabase(config);
    db = owned.db;
    close = owned.close;
    app = await buildApp(config, { db });
});

afterEach(async () => {
    fixture = { ...initial };
    await app.server.pluginRegistry.uninstall(pluginId).catch(() => undefined);
});

afterAll(async () => {
    await db?.execute(sql`delete from plugin where id = ${pluginId}`);
    await app?.close();
    await close?.();
    await new Promise<void>((resolve) => origin.close(() => resolve()));
});

const registry = () => app.server.pluginRegistry;
const asset = (path: string) => app.server.inject({ method: "GET", url: `/api/plugins/${pluginId}/assets${path}` });
const pem = (key: KeyObject) => key.export({ type: "spki", format: "pem" }) as string;

describe("installing a signed plugin", () => {
    it("pins the key it is signed with and says so", async () => {
        const plugin = await registry().install(originUrl);
        expect(plugin.publisher?.fingerprint).toBe(fingerprintOfPem(pem(publisher.publicKey)));
        expect(plugin.publisher?.signedAt).toBe(initial.signedAt);
    });

    it("refuses a key other than the one the installer names", async () => {
        await expect(
            registry().install(originUrl, true, { expect: fingerprintOfPem(pem(stranger.publicKey)) })
        ).rejects.toThrow(/not signed by the key/);
    });

    it("refuses a bundle whose files are not the ones signed", async () => {
        fixture.swappedBody = "alert('not what was signed');\n";
        await expect(registry().install(originUrl)).rejects.toThrow(/could not be copied/);
    });

    it("installs an unsigned plugin, and says it is unsigned", async () => {
        fixture.key = undefined;
        expect((await registry().install(originUrl)).publisher).toBeNull();
    });
});

describe("updating a signed plugin", () => {
    const rebuild = (changes: Partial<Fixture>) => {
        fixture = { ...fixture, entry: "/assets/entry-Ef56Gh78.js", entryBody: "export const v = 2;\n", ...changes };
    };
    const installedEntry = async () =>
        ((await registry().get(pluginId)).manifest as { frontend: { entry: string } }).frontend.entry;

    it("adopts a later build signed by the same key", async () => {
        await registry().install(originUrl);
        rebuild({ signedAt: "2026-12-03T11:00:00.000Z" });
        expect(await registry().syncFromOrigins("test")).toBeGreaterThanOrEqual(1);
        expect(await installedEntry()).toBe("/assets/entry-Ef56Gh78.js");
    });

    it("refuses another key, an older build, an unsigned build and changed bytes", async () => {
        await registry().install(originUrl);
        for (const changes of [
            { key: stranger.privateKey, signedAt: "2026-12-03T11:00:00.000Z" },
            { signedAt: "2026-12-02T10:00:00.000Z" },
            { key: undefined },
            { signedAt: "2026-12-03T11:00:00.000Z", swappedBody: "alert(1);\n" }
        ]) {
            fixture = { ...initial };
            rebuild(changes);
            await registry().syncFromOrigins("test");
            expect(await installedEntry(), JSON.stringify(changes)).toBe(initial.entry);
        }
    });

    it("lets an administrator re-install with a new key", async () => {
        await registry().install(originUrl);
        rebuild({ key: stranger.privateKey });
        const plugin = await registry().install(originUrl);
        expect(plugin.publisher?.fingerprint).toBe(fingerprintOfPem(pem(stranger.publicKey)));
    });
});

describe("serving a signed plugin", () => {
    it("serves the signed bytes from the copy, whatever the origin serves now", async () => {
        await registry().install(originUrl);
        fixture.swappedBody = "alert('changed after it was installed');\n";
        const response = await asset(initial.entry);
        expect(response.statusCode).toBe(200);
        expect(response.body).toBe(initial.entryBody);
    });

    it("never falls back to the origin for a file the copy does not hold", async () => {
        await registry().install(originUrl);
        // The manifest allowlists `/assets/*`; the origin would serve this, and must not be asked.
        fixture.entry = "/assets/other-Zz99Yy88.js";
        expect((await asset("/assets/other-Zz99Yy88.js")).statusCode).toBe(404);
    });
});
