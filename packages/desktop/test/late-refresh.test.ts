import { createServer, type Server } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import { LocalOrigin, launchHeader, type RunningOrigin } from "../src/origin.js";
import { Session } from "../src/session.js";
import { ShellSource } from "../src/shell-source.js";
import { tempDir } from "./harness/tmp.js";

/**
 * **A refresh the window gave up on is not given up on upstream** (`origin/late-refresh.ts`).
 *
 * The server rotates the session the moment a refresh arrives. On a bad network the answer comes
 * after the window's deadline; this origin used to abort it and keep the old cookie, and the next
 * refresh presented a token the server had rotated away — reuse detection, the family revoked, the
 * phone signed out for good (2026-11-27).
 */

const log = createLogger({ level: "error", console: false });
const box = {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(`enc:${plain}`, "utf8"),
    decryptString: (encrypted: Buffer) => encrypted.toString("utf8").replace(/^enc:/, "")
};
const user = { id: "u", email: "a@b", displayName: "A", role: "member", totpEnabled: false, settings: {} };

let upstream: Server;
let origin: LocalOrigin;
let running: RunningOrigin;
let session: Session;
/** The cookie each refresh presented, in order. */
const presented: (string | undefined)[] = [];
let rotations = 0;

beforeAll(async () => {
    upstream = createServer((request, response) => {
        if (request.url === "/api/health") {
            // The connection reset: a plain refusal, which is evidence at once — the origin is
            // impatient from here on, and gives a request four seconds.
            request.socket.destroy();
            return;
        }
        if (request.url === "/api/auth/login" || request.url === "/api/auth/refresh") {
            const rotation = request.url === "/api/auth/refresh" ? ++rotations : 0;
            if (rotation) {
                presented.push(request.headers.cookie);
            }
            // The first refresh answers well after the window's impatient four seconds.
            const delay = rotation === 1 ? 5_500 : 0;
            setTimeout(() => {
                response.writeHead(200, {
                    "content-type": "application/json",
                    "set-cookie": `note_refresh=rotated-${rotation}; Path=/api/auth; HttpOnly; SameSite=Strict`
                });
                response.end(JSON.stringify({ accessToken: `token-${rotation}`, expiresIn: 900, user }));
            }, delay);
            return;
        }
        response.writeHead(404);
        response.end();
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address();
    const upstreamUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

    const dir = tempDir("note-late-refresh-");
    mkdirSync(join(dir, "bundled"), { recursive: true });
    writeFileSync(join(dir, "bundled", "index.html"), "<!doctype html><title>bundled</title>");
    session = new Session(join(dir, "session.json"), box, log);
    session.setServerUrl(upstreamUrl);
    const shell = new ShellSource({ bundled: join(dir, "bundled"), cacheRoot: join(dir, "cache"), session, log });
    origin = new LocalOrigin({ session, shell, log });
    running = await origin.start();
});

afterAll(async () => {
    await origin?.stop();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
});

const ask = (path: string, init: RequestInit = {}): Promise<Response> =>
    fetch(`http://127.0.0.1:${running.port}${path}`, {
        ...init,
        headers: { ...(init.headers ?? {}), [launchHeader]: running.secret }
    });

describe("a refresh that answers after the window stopped waiting", () => {
    it("keeps the cookie it was answered with, and the next refresh presents that one", async () => {
        await ask("/api/auth/login", { method: "POST", body: "{}" });
        expect(session.refreshCookie()).toBe("note_refresh=rotated-0");

        // A failed probe: the origin gives the server two seconds from now on.
        await ask("/api/health");

        const started = Date.now();
        const first = await ask("/api/auth/refresh", { method: "POST" });
        // The window was not kept waiting for the slow answer…
        expect(Date.now() - started).toBeLessThan(5_400);
        await first.arrayBuffer();

        // …and the next refresh, sent at once, waits for it and carries the cookie it set.
        const second = await ask("/api/auth/refresh", { method: "POST" });
        expect(second.status).toBe(200);
        expect(presented).toEqual(["note_refresh=rotated-0", "note_refresh=rotated-1"]);
        expect(session.refreshCookie()).toBe("note_refresh=rotated-2");
    }, 20_000);
});
