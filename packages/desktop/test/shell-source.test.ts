import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import { Session } from "../src/session.js";
import { nativeContract, ShellSource } from "../src/shell-source.js";
import { tempDir } from "./harness/tmp.js";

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
/** What `/index.html` says, so a test can change the shell under a running app. */
let indexHtml = "<!doctype html><title>server shell</title>";
/** What `/src/main.ts` says, which is a development server's answer and changes under its own name. */
let mainTs = "import '/node_modules/.vite/deps/vue.js?v=first';";
/**
 * A server that answers every unknown path with the shell.
 *
 * Not an exotic configuration — it is what a single-page app *is*. `infra/docker/nginx-client.conf`
 * ends in `try_files $uri $uri/ /index.html` and Vite does the same in memory, which is why
 * `/native-contract.json` comes back as HTML from a development server rather than as a 404.
 */
let singlePageFallback = false;
/** What the server says this build is called, or nothing for a server that names no build. */
let build: string | undefined = "build-one";
/** A file with no hash in its name: the kind a stamp exists to say something about. */
let themeJs = "window.theme = 1;";
/** Every path the server was asked for, so a launch can be shown to ask about almost nothing. */
let asked: string[] = [];

beforeEach(async () => {
    contract = nativeContract;
    indexHtml = "<!doctype html><title>server shell</title>";
    mainTs = "import '/node_modules/.vite/deps/vue.js?v=first';";
    singlePageFallback = false;
    build = "build-one";
    themeJs = "window.theme = 1;";
    asked = [];
    upstream = createServer((request, response) => {
        asked.push(request.url ?? "");
        if (request.url === "/native-contract.json" && !singlePageFallback) {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ contract, ...(build && { build }) }));
            return;
        }
        if (request.url === "/index.html") {
            response.writeHead(200, { "content-type": "text/html" });
            response.end(indexHtml);
            return;
        }
        if (request.url === "/src/main.ts") {
            response.writeHead(200, { "content-type": "text/javascript" });
            response.end(mainTs);
            return;
        }
        if (request.url === "/theme.js") {
            response.writeHead(200, { "content-type": "text/javascript" });
            response.end(themeJs);
            return;
        }
        if (request.url === "/assets/app-abc123.js") {
            response.writeHead(200, { "content-type": "text/javascript" });
            response.end("export const built = 1;");
            return;
        }
        if (singlePageFallback) {
            // Everything it does not have is a client route, answered with the shell.
            response.writeHead(200, { "content-type": "text/html" });
            response.end(indexHtml);
            return;
        }
        response.writeHead(404);
        response.end();
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address();
    upstreamUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

    dir = tempDir("note-shell-");
    mkdirSync(join(dir, "bundled"), { recursive: true });
    writeFileSync(join(dir, "bundled", "index.html"), "<!doctype html><title>bundled shell</title>");
    session = new Session(join(dir, "session.json"), box, log);
    session.setServerUrl(upstreamUrl);
});

afterEach(async () => {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
});

/** What Vite serves: its own client, injected into the page, and modules under `/src/`. */
const viteShell = '<!doctype html><script type="module" src="/@vite/client"></script><title>dev</title>';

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
     * `frame-ancestors 'none'` on everything, except the one page the shell frames (ADR 0225). Sent
     * on the sandbox too, it is a frame that never loads and an Office file that never draws.
     */
    it("lets the sandbox, and only the sandbox, be framed by its own origin", async () => {
        mkdirSync(join(dir, "bundled", "sandbox"), { recursive: true });
        writeFileSync(join(dir, "bundled", "sandbox", "frame.html"), "<!doctype html><title>Sandbox</title>");
        const shell = source();
        await shell.refresh();

        const sandbox = capture();
        await shell.serve("/sandbox/frame.html", sandbox.response);
        expect(sandbox.body()).toContain("Sandbox");
        expect(sandbox.headers()["content-security-policy"]).toBe("frame-ancestors 'self';");

        const page = capture();
        await shell.serve("/", page.response);
        expect(page.headers()["content-security-policy"]).toBe("frame-ancestors 'none';");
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

    /**
     * The bug this pair exists for. A path that is not content-hashed can say something different
     * tomorrow under the same name, and a cache that answers it without asking is a file frozen at
     * whatever it happened to say the first time — for ever, because nothing revalidates it.
     *
     * With no build named — a development server, or a deployment older than the stamp — asking is
     * the only way to find out, so it asks. See the stamp tests below for the other half.
     */
    it("asks again for a name whose contents can change, when no build is named", async () => {
        build = undefined;
        const shell = source();
        await shell.refresh();
        await shell.serve("/src/main.ts", capture().response);

        mainTs = "import '/node_modules/.vite/deps/vue.js?v=second';";
        const again = capture();
        await shell.serve("/src/main.ts", again.response);
        expect(again.body()).toContain("v=second");
    });

    it("answers a content-hashed asset from the cache without asking", async () => {
        const shell = source();
        await shell.refresh();
        await shell.serve("/assets/app-abc123.js", capture().response);

        // A name Vite hashed cannot describe two files, so a server that is gone changes nothing.
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        const offline = capture();
        await shell.serve("/assets/app-abc123.js", offline.response);
        expect(offline.body()).toContain("export const built = 1;");
    });

    /**
     * A path that names a **directory** of the cache is not a file in it. `existsSync` said yes to
     * `assets/`, and reading it threw `EISDIR` out of `serve` — a failed request rather than the
     * client route an extensionless path is.
     */
    it("does not read a directory of the cache as a file", async () => {
        const shell = source();
        await shell.refresh();
        await shell.serve("/", capture().response);
        await shell.serve("/assets/app-abc123.js", capture().response);

        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        const answer = capture();
        await shell.serve("/assets", answer.response);
        expect(answer.status()).toBe(200);
        expect(answer.body()).toContain("server shell");
    });

    /**
     * A development server is not a deployment: its shell needs the module graph behind it, so a
     * cached copy is a blank window on the next launch with no server — which is exactly what one
     * was, with a console full of 404s for dependency URLs whose hashes had moved on.
     */
    it("never keeps a development server's shell", async () => {
        indexHtml = viteShell;
        singlePageFallback = true;
        const shell = source();
        await shell.refresh();

        const live = capture();
        await shell.serve("/", live.response);
        expect(live.body()).toContain("/@vite/client");

        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        const offline = capture();
        await shell.serve("/", offline.response);
        expect(offline.body()).toContain("bundled shell");
    });

    /**
     * The recovery, for a cache an older build of this file already filled from Vite. It is
     * recognised on the way out and thrown away, so the app is fixed by being opened rather than by
     * somebody being told to delete a directory.
     */
    it("throws away a cache that was written from a development server", async () => {
        const cached = join(dir, "cache", createHash("sha256").update(upstreamUrl).digest("hex").slice(0, 16));
        mkdirSync(cached, { recursive: true });
        writeFileSync(join(cached, "index.html"), viteShell);
        writeFileSync(join(cached, "src.js"), "stale");

        // Offline, so nothing can refresh it: the poisoned copy is all there is, and it is refused.
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        const shell = source();
        await shell.refresh();

        const answer = capture();
        await shell.serve("/", answer.response);
        expect(answer.body()).toContain("bundled shell");
        expect(existsSync(join(cached, "src.js"))).toBe(false);
    });

    /**
     * A server that answers every unknown path with the shell — which every single-page deployment
     * does — used to throw `JSON.parse` out of the contract check and abandon the whole refresh, so
     * the app went on serving whatever it had cached and never picked up another shell again.
     */
    it("reads no contract from a server that answers the shell instead", async () => {
        singlePageFallback = true;
        indexHtml = "<!doctype html><title>server shell</title>";
        const shell = source();
        await shell.refresh();

        expect(shell.outdated).toBeUndefined();
        // Cached, which is the half that was lost: the throw happened before `/index.html` was ever
        // fetched, so the refresh that a launch depends on quietly did nothing at all.
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        const answer = capture();
        await shell.serve("/", answer.response);
        expect(answer.body()).toContain("server shell");
    });

    /** ...and the same fallback must not fill the cache with copies of the page under other names. */
    it("does not keep the shell under the name of a file the server does not have", async () => {
        singlePageFallback = true;
        const shell = source();
        await shell.refresh();
        // A name this server has no file for, so the fallback answers it with the page itself.
        await shell.serve("/missing-chunk.js", capture().response);

        const cached = join(dir, "cache", createHash("sha256").update(upstreamUrl).digest("hex").slice(0, 16));
        expect(existsSync(join(cached, "missing-chunk.js"))).toBe(false);
    });

    /**
     * The point of the stamp. A launch against the build the cache already holds asks one question —
     * "which build is this?" — and nothing else, for any file, however many are requested.
     */
    it("asks nothing more once the server names the build the cache holds", async () => {
        const first = source();
        await first.refresh();
        await first.serve("/", capture().response);
        await first.serve("/theme.js", capture().response);

        // A second launch, same build.
        asked = [];
        const second = source();
        await second.refresh();
        const index = capture();
        await second.serve("/", index.response);
        const theme = capture();
        await second.serve("/theme.js", theme.response);

        expect(asked).toEqual(["/native-contract.json"]);
        expect(index.body()).toContain("server shell");
        expect(theme.body()).toBe("window.theme = 1;");
    });

    /**
     * And the other half: a name whose bytes can change under it is not kept across a build that
     * moved. `theme.js` is the case — it is loaded by an unhashed name, so nothing but the stamp
     * can say that it is not the file it was.
     */
    it("drops what a new build can change silently, and keeps what it cannot", async () => {
        const first = source();
        await first.refresh();
        await first.serve("/theme.js", capture().response);
        await first.serve("/assets/app-abc123.js", capture().response);

        themeJs = "window.theme = 2;";
        build = "build-two";
        indexHtml = "<!doctype html><title>server shell two</title>";

        const second = source();
        await second.refresh();
        const theme = capture();
        await second.serve("/theme.js", theme.response);
        expect(theme.body()).toBe("window.theme = 2;");

        // The hashed one was not re-fetched: its name is its identity, so it cannot have changed.
        asked = [];
        const asset = capture();
        await second.serve("/assets/app-abc123.js", asset.response);
        expect(asked).toEqual([]);
        expect(asset.body()).toContain("export const built = 1;");
    });

    /** A server that names no build is the old conversation, one question per file. */
    it("goes on asking about every mutable name when the server names no build", async () => {
        build = undefined;
        const shell = source();
        await shell.refresh();
        await shell.serve("/theme.js", capture().response);

        asked = [];
        await shell.serve("/theme.js", capture().response);
        expect(asked).toEqual(["/theme.js"]);
    });

    it("refuses to be walked out of its own directory", async () => {
        const shell = source();
        await shell.refresh();

        const answer = capture();
        await shell.serve("/../../etc/passwd", answer.response);
        expect(answer.body()).toContain("<!doctype html>");
    });
});

/**
 * What the app can say about its own code, which until now was nothing.
 *
 * Every fact here was already in this class and never left it: which build the server declared,
 * whether the cache is that build's, how much is on the disk, and where each file served this launch
 * came from. The last one is the load-bearing one — "cached" is a claim about traffic, and a copy
 * that is quietly re-fetching everything on every launch looks exactly like one that is not.
 */
describe("what the shell source reports", () => {
    it("says the cache is the build the server has, once the stamp matches", async () => {
        const first = source();
        await first.refresh();
        await first.serve("/", capture().response);
        await first.serve("/theme.js", capture().response);

        // A second launch of the same build: the stamp matches, so both files come off this machine.
        const second = source();
        await second.refresh();
        await second.serve("/", capture().response);
        await second.serve("/theme.js", capture().response);

        const report = second.report();
        expect(report.source).toBe("cache");
        expect(report.trusted).toBe(true);
        expect(report.build).toBeTruthy();
        expect(report.checkedAt).toBeTruthy();
        // Both files came off this machine, which is the whole claim the stamp makes.
        expect(report.served).toEqual({ cache: 2, server: 0, bundled: 0 });
        expect(report.cached.files).toBeGreaterThan(0);
        expect(report.cached.bytes).toBeGreaterThan(0);
    });

    it("says the files came from the server on a launch that had to fetch them", async () => {
        const shell = source();
        await shell.refresh();
        await shell.serve("/theme.js", capture().response);

        const report = shell.report();
        expect(report.source).toBe("server");
        expect(report.served.server).toBe(1);
        expect(report.served.cache).toBe(0);
    });

    it("names the installer's copy, and why, when the server's shell needs a newer app", async () => {
        contract = nativeContract + 1;
        const shell = source();
        await shell.refresh();
        await shell.serve("/", capture().response);

        const report = shell.report();
        expect(report.source).toBe("bundled");
        expect(report.refused).toEqual({ needs: nativeContract + 1, have: nativeContract });
        expect(report.served.bundled).toBe(1);
        expect(report.message).toContain("needs desktop app");
    });

    it("says a development shell is not kept", async () => {
        indexHtml = viteShell;
        const shell = source();
        await shell.refresh();

        expect(shell.report().source).toBe("development");
        expect(shell.report().cached.files).toBe(0);
    });

    it("says the server could not be reached, rather than nothing", async () => {
        session.setServerUrl("http://127.0.0.1:1");
        const shell = source();
        await shell.refresh();

        const report = shell.report();
        expect(report.source).toBe("bundled");
        expect(report.message).toContain("could not be reached");
    });
});

/**
 * The window opens before the server has been asked anything (ADR 0002).
 *
 * The check used to be awaited in front of the first paint, which on a slow-but-reachable server is
 * four seconds of nothing on screen — in front of an app that is holding the whole shell on disk. So
 * `serve` has to answer out of the cache before `refresh` has run, and `refresh` has to say whether
 * what it found is worth reloading the window for.
 */
describe("a launch that does not wait for the check", () => {
    /** Fills the cache and stamps it, as a previous launch would have. */
    async function aPreviousLaunch(): Promise<void> {
        const shell = source();
        await shell.refresh();
        await shell.serve("/", capture().response);
        await shell.serve("/theme.js", capture().response);
    }

    it("answers out of a stamped cache before anything has been asked of the server", async () => {
        await aPreviousLaunch();

        asked = [];
        const shell = source();
        const index = capture();
        await shell.serve("/", index.response);
        const theme = capture();
        await shell.serve("/theme.js", theme.response);

        expect(index.body()).toContain("server shell");
        expect(theme.body()).toBe("window.theme = 1;");
        expect(asked).toEqual([]);
    });

    it("reports nothing to reload when the server is serving the build the cache holds", async () => {
        await aPreviousLaunch();

        const shell = source();
        await shell.serve("/", capture().response);
        await expect(shell.refresh()).resolves.toEqual({ changed: false });
    });

    it("asks for a reload when the build has really moved", async () => {
        await aPreviousLaunch();
        build = "build-two";
        indexHtml = "<!doctype html><title>server shell two</title>";

        const shell = source();
        const early = capture();
        await shell.serve("/", early.response);
        // What the window opened on: this machine's shell, drawn without asking.
        expect(early.body()).toContain("server shell");

        await expect(shell.refresh()).resolves.toEqual({ changed: true });
        const later = capture();
        await shell.serve("/", later.response);
        expect(later.body()).toContain("server shell two");
    });

    it("asks for a reload when the server's shell needs a newer installer", async () => {
        await aPreviousLaunch();
        contract = nativeContract + 1;

        const shell = source();
        await expect(shell.refresh()).resolves.toEqual({ changed: true });
        const answer = capture();
        await shell.serve("/", answer.response);
        expect(answer.body()).toContain("bundled shell");
    });

    /**
     * With nothing stamped there is no coherent shell to be early with — a cache half-filled by a
     * launch that never confirmed a build — so the server is asked first, as it always was.
     */
    it("still asks the server first when the cache has no stamp", async () => {
        build = undefined;
        const first = source();
        await first.refresh();
        await first.serve("/", capture().response);

        asked = [];
        const second = source();
        await second.serve("/", capture().response);
        expect(asked).toContain("/index.html");
    });

    it("does not ask for a reload when the server cannot be reached at all", async () => {
        await aPreviousLaunch();
        session.setServerUrl("http://127.0.0.1:1");

        const shell = source();
        await expect(shell.refresh()).resolves.toEqual({ changed: false });
    });
});
