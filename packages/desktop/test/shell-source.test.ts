import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import { Session } from "../src/session.js";
import { nativeContract, ShellSource } from "../src/shell-source.js";

/**
 * Which shell the window gets: the server's, the cached one, or the one in the installer — and the
 * one case where the server's is refused, which is the whole reason the desktop app can update itself
 * without an update feed.
 */

const log = createLogger({ level: "error", console: false });
const box = {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(plain, "utf8"),
    decryptString: (encrypted: Buffer) => encrypted.toString("utf8")
};

/** A `ServerResponse` reduced to what `serve` writes, so a test can read the answer back. */
function capture(): {
    response: ServerResponse;
    body: () => string;
    status: () => number;
    headers: () => Record<string, string>;
} {
    let status = 0;
    let headers: Record<string, string> = {};
    const chunks: Buffer[] = [];
    const fake = {
        writeHead(code: number, given?: Record<string, string>) {
            status = code;
            headers = given ?? {};
            return fake;
        },
        end(chunk?: Buffer | string) {
            if (chunk !== undefined) {
                chunks.push(Buffer.from(chunk as Buffer));
            }
            return fake;
        }
    } as unknown as ServerResponse;
    return {
        response: fake,
        body: () => Buffer.concat(chunks).toString("utf8"),
        status: () => status,
        headers: () => headers
    };
}

let upstream: Server;
let upstreamUrl: string;
let contract = nativeContract;
let dir: string;
let session: Session;

beforeEach(async () => {
    contract = nativeContract;
    upstream = createServer((request, response) => {
        if (request.url === "/native-contract.json") {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ contract }));
            return;
        }
        if (request.url === "/index.html") {
            response.writeHead(200, { "content-type": "text/html" });
            response.end("<!doctype html><title>server shell</title>");
            return;
        }
        response.writeHead(404);
        response.end();
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address();
    upstreamUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

    dir = mkdtempSync(join(tmpdir(), "note-shell-"));
    mkdirSync(join(dir, "bundled"), { recursive: true });
    writeFileSync(join(dir, "bundled", "index.html"), "<!doctype html><title>bundled shell</title>");
    session = new Session(join(dir, "session.json"), box, log);
    session.setServerUrl(upstreamUrl);
});

afterEach(async () => {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
});

function source(): ShellSource {
    return new ShellSource({ bundled: join(dir, "bundled"), cacheRoot: join(dir, "cache"), session, log });
}

describe("the shell source", () => {
    it("prefers the server's shell and caches it", async () => {
        const shell = source();
        await shell.refresh();

        const first = capture();
        await shell.serve("/", first.response);
        expect(first.body()).toContain("server shell");

        // The server is gone; the cache is what is left, and it is enough.
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        const second = capture();
        await shell.serve("/", second.response);
        expect(second.body()).toContain("server shell");
    });

    it("falls back to the installer's copy when there is nothing else", async () => {
        session.setServerUrl("http://127.0.0.1:1");
        const shell = source();
        await shell.refresh();

        const answer = capture();
        await shell.serve("/", answer.response);
        expect(answer.body()).toContain("bundled shell");
    });

    /**
     * The failure this exists to prevent: a server upgraded to a shell that uses a bridge method this
     * installer does not have would otherwise be a window that fails at load, on every machine that
     * had not been reinstalled, with no way to recover from inside itself.
     */
    it("refuses a shell that needs a newer desktop app, and says so", async () => {
        contract = nativeContract + 1;
        const shell = source();
        await shell.refresh();

        expect(shell.outdated).toEqual({ needs: nativeContract + 1, have: nativeContract });
        const answer = capture();
        await shell.serve("/", answer.response);
        expect(answer.body()).toContain("bundled shell");
    });

    it("accepts a shell that asks for less than this app offers", async () => {
        contract = nativeContract - 1;
        const shell = source();
        await shell.refresh();

        expect(shell.outdated).toBeUndefined();
        const answer = capture();
        await shell.serve("/", answer.response);
        expect(answer.body()).toContain("server shell");
    });

    it("refuses to be walked out of its own directory", async () => {
        const shell = source();
        await shell.refresh();

        const answer = capture();
        await shell.serve("/../../etc/passwd", answer.response);
        expect(answer.body()).toContain("<!doctype html>");
    });
});
