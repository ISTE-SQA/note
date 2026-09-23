import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brotliCompressSync } from "node:zlib";
import { acceptsEncodingHeader } from "@note/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import { LocalOrigin, launchHeader, type RunningOrigin } from "../src/origin.js";
import { Session } from "../src/session.js";
import { ShellSource } from "../src/shell-source.js";
import { loadKey } from "../src/store/crypto.js";
import { LocalStore } from "../src/store/store.js";
import { tempDir } from "./harness/tmp.js";

/**
 * The proxy asks for compressed, validated answers and hands the window plain, whole ones.
 *
 * The upstream here does what `packages/server/src/http/transport.ts` does for a client that sends
 * {@link acceptsEncodingHeader}: brotli, a weak entity tag, and a 304 when it is asked with that tag.
 */
const log = createLogger({ level: "error", console: false });
const box = {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(`enc:${plain}`, "utf8"),
    decryptString: (encrypted: Buffer) => encrypted.toString("utf8").replace(/^enc:/, "")
};

const level = JSON.stringify({ items: Array.from({ length: 50 }, (_, i) => ({ id: i, title: `Row ${i}` })) });
const etag = 'W/"level-v1"';

let upstream: Server;
let asked: IncomingHttpHeaders[];
let origin: LocalOrigin;
let running: RunningOrigin;
let store: LocalStore;

beforeEach(async () => {
    asked = [];
    upstream = createServer((request, response) => {
        asked.push(request.headers);
        if (request.headers["if-none-match"] === etag) {
            response.writeHead(304, { etag });
            response.end();
            return;
        }
        const encoded = request.headers[acceptsEncodingHeader] === "1";
        response.writeHead(200, {
            "content-type": "application/json",
            ...(encoded && { "content-encoding": "br", etag })
        });
        response.end(encoded ? brotliCompressSync(level) : level);
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address();
    const upstreamUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

    const dir = tempDir("note-revalidate-");
    mkdirSync(join(dir, "bundled"), { recursive: true });
    writeFileSync(join(dir, "bundled", "index.html"), "<!doctype html><title>bundled</title>");
    const session = new Session(join(dir, "session.json"), box, log);
    session.setServerUrl(upstreamUrl);
    const sealer = loadKey(box, session.storeKey(), (value) => session.rememberStoreKey(value))!;
    store = new LocalStore(join(dir, "store.sqlite"), sealer, log);
    const shell = new ShellSource({ bundled: join(dir, "bundled"), cacheRoot: join(dir, "cache"), session, log });
    origin = new LocalOrigin({ session, shell, log, store });
    running = await origin.start();
});

afterEach(async () => {
    await origin?.stop();
    store?.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
});

const ask = (path: string, headers: Record<string, string> = {}): Promise<Response> =>
    fetch(`http://127.0.0.1:${running.port}${path}`, { headers: { ...headers, [launchHeader]: running.secret } });

describe("the proxy and the server's encodings", () => {
    it("asks for them, and hands the window the plain body with no encoding on it", async () => {
        const answer = await ask("/api/some/level");
        expect(asked[0]?.[acceptsEncodingHeader]).toBe("1");
        expect(asked[0]?.["accept-encoding"]).toContain("br");
        expect(answer.status).toBe(200);
        expect(answer.headers.get("content-encoding")).toBeNull();
        expect(await answer.text()).toBe(level);
    });

    it("asks whether a held answer has changed, and answers the window whole from the copy when not", async () => {
        await (await ask("/api/some/level")).text();
        const again = await ask("/api/some/level");
        expect(asked[1]?.["if-none-match"]).toBe(etag);
        expect(again.status).toBe(200);
        expect(await again.text()).toBe(level);
    });

    it("never sends the window's own validator up, which may name something the copy does not hold", async () => {
        const answer = await ask("/api/other/level", { "if-none-match": etag });
        expect(asked[0]?.["if-none-match"]).toBeUndefined();
        expect(answer.status).toBe(200);
        expect(await answer.text()).toBe(level);
        // And now it is held, so the next read is a question.
        await ask("/api/other/level");
        expect(asked[1]?.["if-none-match"]).toBe(etag);
    });
});
