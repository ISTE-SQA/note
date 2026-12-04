import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { serveRpc, type RpcServer } from "../src/rpc.js";
import { waitForToken } from "../src/token.js";

/**
 * A plugin service serves its own bundle beside `/rpc` (ADR 0233), and waits for its token serving
 * only that. Against a real listener on a real port, because what matters is what goes over the wire.
 */

let dir: string;
let rpc: RpcServer;
let base: string;

beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "note-bundle-"));
    await mkdir(join(dir, "dist", "assets"), { recursive: true });
    await writeFile(join(dir, "dist", "plugin.json"), JSON.stringify({ id: "dev.note.x" }));
    await writeFile(join(dir, "dist", "assets", "index-BQIjMPTe.js"), "export const x = 1;\n");
    await writeFile(join(dir, "dist", "assets", "index-BQIjMPTe.js.map"), "{}");
    await writeFile(join(dir, "secret.txt"), "outside the bundle");

    rpc = serveRpc({
        token: "t0ken",
        port: 0,
        host: "127.0.0.1",
        bundle: join(dir, "dist"),
        handlers: { ping: () => "pong" }
    });
    base = `http://127.0.0.1:${await rpc.listening}`;
});

afterAll(async () => {
    await rpc.close();
    await rm(dir, { recursive: true, force: true });
});

describe("a service's own bundle", () => {
    it("serves plugin.json uncached and a hashed file as immutable, with no credential", async () => {
        const manifest = await fetch(`${base}/plugin.json`);
        expect(manifest.status).toBe(200);
        expect(manifest.headers.get("content-type")).toContain("application/json");
        expect(manifest.headers.get("cache-control")).toBe("no-cache");
        expect(await manifest.json()).toEqual({ id: "dev.note.x" });

        const entry = await fetch(`${base}/assets/index-BQIjMPTe.js`);
        expect(entry.status).toBe(200);
        expect(entry.headers.get("content-type")).toContain("text/javascript");
        expect(entry.headers.get("cache-control")).toContain("immutable");
        expect(await entry.text()).toBe("export const x = 1;\n");
    });

    it("serves nothing outside the bundle, and no source maps", async () => {
        for (const path of ["/../secret.txt", "/%2e%2e/secret.txt", "/assets/index-BQIjMPTe.js.map", "/nope.js"]) {
            expect((await fetch(`${base}${path}`)).status, path).toBe(404);
        }
    });

    it("still holds /rpc to the token", async () => {
        const call = (token: string) =>
            fetch(`${base}/rpc`, {
                method: "POST",
                headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
                body: JSON.stringify({ action: "ping" })
            });
        expect((await call("wrong")).status).toBe(401);
        expect(await (await call("t0ken")).json()).toEqual({ result: "pong" });
    });
});

describe("waiting for a token", () => {
    const saved = { ...process.env };
    afterEach(() => {
        process.env = { ...saved };
    });

    it("answers at once with a token from the environment, the service's own first", async () => {
        process.env.XTEST_SERVICE_TOKEN = "own";
        process.env.NOTE_SERVICE_TOKEN = "shared";
        const token = await waitForToken({ env: "XTEST", pluginId: "dev.note.x", port: 0, bundle: dir });
        expect(token).toBe("own");
    });

    it("waits until the token file has something in it", async () => {
        delete process.env.XTEST_SERVICE_TOKEN;
        delete process.env.NOTE_SERVICE_TOKEN;
        const file = join(dir, "token");
        process.env.NOTE_SERVICE_TOKEN_FILE = file;

        let settled = false;
        const waiting = waitForToken({ env: "XTEST", pluginId: "dev.note.x", port: 0, bundle: dir, pollMs: 20 }).then(
            (token) => {
                settled = true;
                return token;
            }
        );
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(settled).toBe(false);

        await writeFile(file, "from-the-secret\n");
        expect(await waiting).toBe("from-the-secret");
    });
});
