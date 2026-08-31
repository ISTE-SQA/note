import { createServer, type Server } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer as netServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createLogger } from "../src/logger.js";
import { LocalOrigin, launchHeader, type RunningOrigin } from "../src/origin.js";
import { Session } from "../src/session.js";
import { ShellSource } from "../src/shell-source.js";

/**
 * The loopback origin, against a stub Note server.
 *
 * Nothing here loads Electron: the origin, the session store and the shell source take their
 * dependencies as plain objects precisely so that the half of the desktop app that has the
 * interesting behaviour can be tested without a window, a display or a packaged build.
 */

const log = createLogger({ level: "error", console: false });

/** `safeStorage`, reduced to what `Session` asks of it. Not encryption — a marker that it was used. */
const box = {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(`enc:${plain}`, "utf8"),
    decryptString: (encrypted: Buffer) => encrypted.toString("utf8").replace(/^enc:/, "")
};

let upstream: Server;
let upstreamUrl: string;
/** Every request the stub server saw, so the test can assert on what was forwarded. */
const seen: {
    url: string;
    method: string;
    cookie: string | undefined;
    authorization: string | undefined;
    body: string;
}[] = [];

let origin: LocalOrigin;
let running: RunningOrigin;
let session: Session;
let dir: string;

beforeAll(async () => {
    upstream = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
            seen.push({
                url: request.url ?? "",
                method: request.method ?? "",
                cookie: request.headers.cookie,
                authorization: request.headers.authorization,
                body: Buffer.concat(chunks).toString("utf8")
            });
            if (request.url === "/api/auth/login") {
                response.writeHead(200, {
                    "content-type": "application/json",
                    "set-cookie": "note_refresh=abc123; Path=/api/auth; HttpOnly; SameSite=Strict"
                });
                response.end(JSON.stringify({ accessToken: "token" }));
                return;
            }
            if (request.url === "/style.css?inline") {
                // What a development server does with a query: the same file, as a module.
                response.writeHead(200, { "content-type": "text/javascript" });
                response.end('export default ".from-a-query{}"');
                return;
            }
            if (request.url === "/index.html") {
                response.writeHead(200, { "content-type": "text/html" });
                response.end("<!doctype html><title>from the server</title>");
                return;
            }
            if (request.url === "/native-contract.json") {
                response.writeHead(200, { "content-type": "application/json" });
                response.end(JSON.stringify({ contract: 1 }));
                return;
            }
            if (!(request.url ?? "").startsWith("/api/")) {
                // A real server answers an unknown *shell* path with the shell or with 404, never
                // with JSON. The single-page fallback is what the desktop app does when neither the
                // cache nor the server has the file — so the stub has to be able to not have it.
                response.writeHead(404);
                response.end();
                return;
            }
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ ok: true, path: request.url }));
        });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address();
    upstreamUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

    dir = mkdtempSync(join(tmpdir(), "note-desktop-"));
    mkdirSync(join(dir, "bundled"), { recursive: true });
    writeFileSync(join(dir, "bundled", "index.html"), "<!doctype html><title>bundled</title>");

    session = new Session(join(dir, "session.json"), box, log);
    session.setServerUrl(upstreamUrl);
    const shell = new ShellSource({
        bundled: join(dir, "bundled"),
        cacheRoot: join(dir, "cache"),
        session,
        log
    });
    origin = new LocalOrigin({ session, shell, log });
    running = await origin.start();
});

afterAll(async () => {
    await origin?.stop();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
});

const withSecret = (path: string, init: RequestInit = {}): Promise<Response> =>
    fetch(`http://127.0.0.1:${running.port}${path}`, {
        ...init,
        headers: { ...(init.headers ?? {}), [launchHeader]: running.secret }
    });

describe("the launch secret", () => {
    it("refuses a request that does not carry it", async () => {
        const response = await fetch(`http://127.0.0.1:${running.port}/`);
        expect(response.status).toBe(403);
    });

    it("lets a navigation carry it in the query, and hands back a cookie for the subresources", async () => {
        const response = await fetch(
            `http://127.0.0.1:${running.port}/?__note_desktop=${encodeURIComponent(running.secret)}`
        );
        expect(response.status).toBe(200);
        expect(response.headers.getSetCookie().join()).toContain("note_desktop=");
    });
});

describe("the first-run page", () => {
    it("is served from the app's own origin, with a policy of its own", async () => {
        const response = await withSecret("/__setup");
        expect(response.status).toBe(200);
        expect(await response.text()).toContain("Connect to Note");
        expect(response.headers.get("content-security-policy")).toContain("script-src 'self'");
    });

    it("serves its script separately, so the page needs no inline script", async () => {
        const response = await withSecret("/__setup.js");
        expect(response.status).toBe(200);
        expect(await response.text()).toContain("window.note.configure");
    });
});

describe("the API proxy", () => {
    it("forwards a request to the configured server", async () => {
        const response = await withSecret("/api/containers/roots");
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ path: "/api/containers/roots" });
    });

    it("streams a body through rather than buffering it", async () => {
        const body = "x".repeat(200_000);
        const response = await withSecret("/api/blobs/upload", { method: "PUT", body });
        expect(response.status).toBe(200);
        expect(seen.at(-1)?.body.length).toBe(body.length);
    });

    /**
     * The point of the whole arrangement: the credential that outlives a reload never reaches the
     * page, so a plugin cannot read it however badly it behaves.
     */
    it("takes the refresh cookie out of the response and keeps it", async () => {
        const response = await withSecret("/api/auth/login", { method: "POST", body: "{}" });
        expect(response.headers.getSetCookie().filter((value) => value.includes("note_refresh"))).toEqual([]);
        expect(session.refreshCookie()).toBe("note_refresh=abc123");
    });

    it("puts it back on the requests that need it, and on no others", async () => {
        await withSecret("/api/auth/refresh", { method: "POST" });
        expect(seen.at(-1)?.cookie).toBe("note_refresh=abc123");

        await withSecret("/api/containers/roots");
        expect(seen.at(-1)?.cookie).toBeUndefined();
    });

    /**
     * The credential a navigation cannot carry (ADR 0007, ADR 0101).
     *
     * An `<img src>` and an `<a download>` send cookies and nothing else, and every `Set-Cookie` is
     * taken here and never passed on — so in the desktop app the media and download cookies do not
     * exist and those requests reached the server with nothing at all. Every avatar, every inline
     * image and the installer link in Settings were answered 401; RocketChat's profile pictures are
     * how it was noticed.
     */
    describe("the bearer a navigation cannot carry", () => {
        beforeEach(async () => {
            // The proxy learns the bearer from a request the page made for its own reasons.
            await withSecret("/api/containers/roots", { headers: { authorization: "Bearer live-token" } });
        });

        it("is put on a blob read that arrives without one", async () => {
            await withSecret("/api/blobs/abc/content?containerId=xyz");
            expect(seen.at(-1)?.authorization).toBe("Bearer live-token");
        });

        it("is put on an installer download that arrives without one", async () => {
            await withSecret("/api/desktop/updates/win-x64/Note.exe");
            expect(seen.at(-1)?.authorization).toBe("Bearer live-token");
        });

        it("is not put on anything else, and never replaces one the page sent", async () => {
            // Not a path a navigation cookie was ever scoped to: the page carries its own bearer for
            // these, and forwarding one it withheld would be this process deciding for it.
            await withSecret("/api/containers/roots");
            expect(seen.at(-1)?.authorization).toBeUndefined();

            await withSecret("/api/blobs/abc/content", { headers: { authorization: "Bearer its-own" } });
            expect(seen.at(-1)?.authorization).toBe("Bearer its-own");

            // A write is not a navigation. Only reads were ever answerable by those cookies.
            await withSecret("/api/blobs/abc/content", { method: "PUT", body: "x" });
            expect(seen.at(-1)?.authorization).toBeUndefined();
        });
    });
});

describe("the shell", () => {
    it("is fetched from the server and cached", async () => {
        const response = await withSecret("/");
        expect(response.status).toBe(200);
        expect(await response.text()).toContain("from the server");
    });

    /**
     * The query is part of the request. Dropping it fetched the wrong thing — and then cached the
     * wrong thing under the right name, which is worse, because the next launch was wrong too.
     */
    it("carries a query string through to the server", async () => {
        const response = await withSecret("/style.css?inline");
        expect(response.headers.get("content-type")).toContain("javascript");
        expect(await response.text()).toContain("export default");
        expect(seen.at(-1)?.url).toBe("/style.css?inline");
    });

    it("answers an unknown path with the shell, because it is a client route", async () => {
        const response = await withSecret("/container/01a0-not-a-real-id");
        expect(response.status).toBe(200);
        expect(await response.text()).toContain("<!doctype html>");
    });
});

/**
 * The question with nothing of ours in the answer.
 *
 * Every failure this proxy records is a `fetch` that did not finish, and from inside `fetch` there is
 * no telling "nothing is listening" from "something accepted and never spoke" from "our own client
 * never dialled". Three faults, three different owners, and a log full of `AbortError` cannot choose
 * between them — which is where a week of this stalled: an app insisting it could not reach a server
 * that was demonstrably up, while holding a live socket to it.
 *
 * So the proxy opens a bare socket and says what happened. Nothing is sent and nothing is read.
 */
describe("when it cannot reach the server", () => {
    it("says whether a socket to it can be opened at all", async () => {
        const lines: { msg: string; fields: Record<string, unknown> }[] = [];
        const loud = {
            debug: () => {},
            info: (fields: Record<string, unknown> | string, message?: string) =>
                lines.push({
                    msg: typeof fields === "string" ? fields : (message ?? ""),
                    fields: typeof fields === "string" ? {} : fields
                }),
            warn: () => {},
            error: () => {}
        };
        const dead = mkdtempSync(join(tmpdir(), "note-origin-dead-"));
        const its = new Session(join(dead, "session.json"), box, loud);
        // A port with nothing behind it: a connection there is refused rather than swallowed, which
        // is one of the three answers this exists to tell apart.
        its.setServerUrl("http://127.0.0.1:9");
        const shell = new ShellSource({
            bundled: join(dead, "bundled"),
            cacheRoot: join(dead, "cache"),
            session: its,
            log: loud
        });
        mkdirSync(join(dead, "bundled"), { recursive: true });
        writeFileSync(join(dead, "bundled", "index.html"), "<!doctype html>");
        const lonely = new LocalOrigin({ session: its, shell, log: loud });
        const there = await lonely.start();
        try {
            // `new URL`, not string concatenation: `running.url` carries the launch secret as a
            // query, so appending a path to it produces a request for `/` — which the shell answers,
            // cheerfully, and nothing about the proxy runs at all.
            await fetch(new URL("/api/health", there.url), { headers: { [launchHeader]: there.secret } }).catch(
                () => undefined
            );
            // The probe is started beside the failure rather than awaited by it: the request must not
            // wait on a diagnostic.
            await vi.waitFor(() => expect(lines.some((line) => line.msg.includes("bare socket"))).toBe(true), {
                timeout: 10_000
            });
            const said = lines.find((line) => line.msg.includes("bare socket"))!;
            expect(said.fields.tcp).toBe("refused");
            expect(said.fields.port).toBe(9);
        } finally {
            await lonely.stop();
            rmSync(dead, { recursive: true, force: true });
        }
    });

    /**
     * **The network is fine and we are not**, which is a state this app can reach on its own.
     *
     * `setGlobalDispatcher` replaces the client every `fetch` uses — the VPN does it — so if what it
     * points at cannot carry traffic, every request hangs while a socket opened earlier goes on
     * working perfectly. That is an app insisting it cannot reach a server that is demonstrably
     * there, and the only thing that fixed it was restarting.
     *
     * The evidence is the pair: requests failing, *and* a bare socket to the same address opening on
     * the first try. Here that is a server which accepts connections and never answers a word.
     */
    /**
     * A server that accepts connections and never answers is **not** our fault, and must not be
     * treated as if it were. This is the counter-test to the one below it, and it is the one that
     * keeps the cure from being applied to a network that is genuinely broken between here and there.
     */
    it("does not blame its own client when nothing answers on a fresh connection either", async () => {
        const quiet = netServer();
        await new Promise<void>((resolve) => quiet.listen(0, "127.0.0.1", resolve));
        const port = (quiet.address() as { port: number }).port;
        const reset: string[] = [];
        const dead = mkdtempSync(join(tmpdir(), "note-origin-quiet-"));
        mkdirSync(join(dead, "bundled"), { recursive: true });
        writeFileSync(join(dead, "bundled", "index.html"), "<!doctype html>");
        const its = new Session(join(dead, "session.json"), box, log);
        its.setServerUrl(`http://127.0.0.1:${port}`);
        const shell = new ShellSource({
            bundled: join(dead, "bundled"),
            cacheRoot: join(dead, "cache"),
            session: its,
            log
        });
        const lonely = new LocalOrigin({
            session: its,
            shell,
            log,
            route: {
                connect: () => Promise.reject(new Error("not used here")),
                resetHttp: (why: string) => reset.push(why)
            }
        });
        const there = await lonely.start();
        try {
            await fetch(new URL("/api/health", there.url), { headers: { [launchHeader]: there.secret } }).catch(
                () => undefined
            );
            // Long enough for the socket probe and the control request to have run and said nothing.
            await new Promise((resolve) => setTimeout(resolve, 11_000));
            expect(reset).toEqual([]);
        } finally {
            await lonely.stop();
            quiet.close();
            rmSync(dead, { recursive: true, force: true });
        }
    }, 30_000);

    /**
     * And the state that *is* ours: a plain request answers on a fresh connection while every request
     * through the pooled client hangs.
     *
     * The two are told apart here by a header — the control request sends no `user-agent` and
     * `fetch` sends one — which is a stand-in and is worth naming as such: a genuinely wedged undici
     * client cannot be produced to order inside a test. What is being tested is the **rule**, which is
     * the part that was wrong for a week: that a disagreement between the shared client and a fresh
     * connection is evidence about the client and not about the network.
     */
    it("puts its HTTP client back on the direct path when a plain request answers and its own does not", async () => {
        const quiet = createServer((request, response) => {
            if (request.headers["user-agent"]) {
                // Everything through the pooled client: accepted, and never answered.
                return;
            }
            response.writeHead(200, { "content-type": "application/json" });
            response.end("{}");
        });
        await new Promise<void>((resolve) => quiet.listen(0, "127.0.0.1", resolve));
        const port = (quiet.address() as { port: number }).port;
        const reset: string[] = [];
        const dead = mkdtempSync(join(tmpdir(), "note-origin-answers-"));
        mkdirSync(join(dead, "bundled"), { recursive: true });
        writeFileSync(join(dead, "bundled", "index.html"), "<!doctype html>");
        const its = new Session(join(dead, "session.json"), box, log);
        its.setServerUrl(`http://127.0.0.1:${port}`);
        const shell = new ShellSource({
            bundled: join(dead, "bundled"),
            cacheRoot: join(dead, "cache"),
            session: its,
            log
        });
        const lonely = new LocalOrigin({
            session: its,
            shell,
            log,
            route: {
                connect: () => Promise.reject(new Error("not used here")),
                resetHttp: (why: string) => reset.push(why)
            }
        });
        const there = await lonely.start();
        try {
            await fetch(new URL("/api/health", there.url), { headers: { [launchHeader]: there.secret } }).catch(
                () => undefined
            );
            await vi.waitFor(() => expect(reset.length).toBeGreaterThan(0), { timeout: 15_000 });
            expect(reset[0]).toContain("plain request to the server answered");
        } finally {
            await lonely.stop();
            quiet.close();
            rmSync(dead, { recursive: true, force: true });
        }
    });
});
