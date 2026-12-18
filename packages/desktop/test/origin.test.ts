import { createServer, request, type Server } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import type { SetupDefaults } from "../src/setup-page.js";
import { LocalOrigin, launchHeader, type RunningOrigin } from "../src/origin.js";
import { withTiming } from "../src/origin/request-timing.js";
import { Session } from "../src/session.js";
import { offlineTokenPrefix } from "@note/protocol";
import { ShellSource } from "../src/shell-source.js";
import { tempDir } from "./harness/tmp.js";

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
    /** How the body was framed on the way upstream: a bodiless write must arrive as neither. */
    transferEncoding: string | undefined;
    contentLength: string | undefined;
    body: string;
}[] = [];

let origin: LocalOrigin;
let shell: ShellSource;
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
                transferEncoding: request.headers["transfer-encoding"],
                contentLength: request.headers["content-length"],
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
            if (request.url === "/api/blobs/plain/content") {
                response.writeHead(200, { "content-type": "application/octet-stream", "content-length": "100000" });
                response.end(Buffer.alloc(100_000, 1));
                return;
            }
            if (request.url === "/api/blobs/packed/content") {
                const packed = gzipSync(Buffer.alloc(100_000, 1));
                response.writeHead(200, {
                    "content-type": "application/octet-stream",
                    "content-encoding": "gzip",
                    "content-length": String(packed.length)
                });
                response.end(packed);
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

    dir = tempDir("note-desktop-");
    mkdirSync(join(dir, "bundled"), { recursive: true });
    writeFileSync(join(dir, "bundled", "index.html"), "<!doctype html><title>bundled</title>");

    session = new Session(join(dir, "session.json"), box, log);
    session.setServerUrl(upstreamUrl);
    shell = new ShellSource({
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

/**
 * The window's URL is `http://127.0.0.1:<port>`, and that string is the **origin** — so the port is
 * not an implementation detail a browser is indifferent to, it is the identity everything client-side
 * is keyed by. `listen(0)` gave a fresh one every launch, which meant a fresh `localStorage` every
 * launch, which meant the shell forgot the arrangement it was in, which workspaces the rail had open
 * and which plugin updates had been seen (ADR 0008). The web version at a fixed address kept all of
 * it; the app came back a stranger every time.
 */
describe("the origin's address", () => {
    it("comes back on the same port a second time, so the shell keeps what it stored", async () => {
        const file = join(dir, "stable.json");
        const shell = new ShellSource({
            bundled: join(dir, "bundled"),
            cacheRoot: join(dir, "cache-stable"),
            session: new Session(file, box, log),
            log
        });

        const first = new LocalOrigin({ session: new Session(file, box, log), shell, log });
        const one = await first.start();
        await first.stop();

        // A second launch: a new process would read the same file, so a new `Session` does too.
        const second = new LocalOrigin({ session: new Session(file, box, log), shell, log });
        const two = await second.start();
        await second.stop();

        expect(two.port).toBe(one.port);
        expect(two.url.split("/?")[0]).toBe(one.url.split("/?")[0]);
        // The secret is not the port: it is minted per launch and is what actually guards the origin.
        expect(two.secret).not.toBe(one.secret);
    });

    /**
     * A remembered port that something else has taken is Tuesday, not an error. The launch loses its
     * `localStorage` and nothing else — and the port it does get is the one remembered next time, so
     * the app settles rather than fighting for an address for ever.
     */
    it("asks for another when the remembered port is taken, and remembers that one", async () => {
        const file = join(dir, "taken.json");
        const shell = new ShellSource({
            bundled: join(dir, "bundled"),
            cacheRoot: join(dir, "cache-taken"),
            session: new Session(file, box, log),
            log
        });

        const first = new LocalOrigin({ session: new Session(file, box, log), shell, log });
        const one = await first.start();
        await first.stop();

        // Somebody else on this machine now holds it.
        const squatter = createServer(() => {});
        await new Promise<void>((resolve) => squatter.listen(one.port, "127.0.0.1", resolve));

        const second = new LocalOrigin({ session: new Session(file, box, log), shell, log });
        const two = await second.start();
        expect(two.port).not.toBe(one.port);
        await second.stop();
        await new Promise<void>((resolve) => squatter.close(() => resolve()));

        // …and the app settled on the new one rather than going back to fighting for the old.
        const third = new LocalOrigin({ session: new Session(file, box, log), shell, log });
        const three = await third.start();
        await third.stop();
        expect(three.port).toBe(two.port);
    });
});

describe("the launch secret", () => {
    it("refuses a request that does not carry it", async () => {
        const response = await fetch(`http://127.0.0.1:${running.port}/`);
        expect(response.status).toBe(403);
    });

    /*
     * The sandbox's requests come from an opaque origin, which a `SameSite=Strict` cookie is never
     * sent to, and Android's WebView has no header to add instead (ADR 0225).
     */
    it("lets the sandbox load its script and a plugin's bundle without it, and nothing else", async () => {
        const bundle = await fetch(`http://127.0.0.1:${running.port}/api/plugins/dev.note.file/assets/assets/pptx.js`);
        expect(bundle.status).toBe(200);
        const loader = await fetch(`http://127.0.0.1:${running.port}/sandbox/frame.js`);
        expect(loader.status).not.toBe(403);
        for (const path of ["/api/plugins", "/api/plugins/dev.note.file/settings", "/api/containers/roots"]) {
            expect((await fetch(`http://127.0.0.1:${running.port}${path}`)).status).toBe(403);
        }
        const write = await fetch(`http://127.0.0.1:${running.port}/api/plugins/dev.note.file/assets/x.js`, {
            method: "POST"
        });
        expect(write.status).toBe(403);
    });

    /*
     * L31 (the 14 December review): the secretless route still ran the whole forward, which learnt
     * the caller's `Authorization` as the bearer the main process reads with. Any process on this
     * machine could set it.
     */
    it("takes nothing from a request without it, credentials least of all", async () => {
        await withSecret("/api/containers/roots", { headers: { authorization: "Bearer the-window" } });
        expect(origin.lastBearer()).toBe("the-window");

        const bundle = await fetch(`http://127.0.0.1:${running.port}/api/plugins/dev.note.file/assets/assets/a.js`, {
            headers: { authorization: "Bearer someone-else", cookie: "note_refresh=planted" }
        });
        expect(bundle.status).toBe(200);
        expect(origin.lastBearer()).toBe("the-window");
        expect(seen.at(-1)).toMatchObject({ url: "/api/plugins/dev.note.file/assets/assets/a.js" });
        expect(seen.at(-1)?.authorization).toBeUndefined();
        expect(seen.at(-1)?.cookie).toBeUndefined();
    });

    /** DNS rebinding: a page elsewhere whose own name now points at 127.0.0.1 sends that name. */
    it("answers only requests addressed to 127.0.0.1 and its own port", async () => {
        const status = (host: string, path: string, secret = true): Promise<number> =>
            new Promise((resolve, reject) => {
                const asking = request(
                    {
                        host: "127.0.0.1",
                        port: running.port,
                        path,
                        headers: { host, ...(secret && { [launchHeader]: running.secret }) }
                    },
                    (answer) => {
                        answer.resume();
                        resolve(answer.statusCode ?? 0);
                    }
                );
                asking.on("error", reject);
                asking.end();
            });
        expect(await status(`127.0.0.1:${running.port}`, "/api/containers/roots")).toBe(200);
        expect(await status(`attacker.example:${running.port}`, "/api/containers/roots")).toBe(403);
        expect(await status(`localhost:${running.port}`, "/")).toBe(403);
        const asset = "/api/plugins/dev.note.file/assets/assets/pptx.js";
        expect(await status(`attacker.example:${running.port}`, asset, false)).toBe(403);
    });

    it("refuses a socket addressed to another name, secret or not", async () => {
        const outcome = await new Promise<string>((resolve) => {
            const asking = request({
                host: "127.0.0.1",
                port: running.port,
                path: "/api/ws",
                headers: {
                    host: `attacker.example:${running.port}`,
                    connection: "Upgrade",
                    upgrade: "websocket",
                    "sec-websocket-version": "13",
                    "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
                    cookie: `note_desktop=${running.secret}`
                }
            });
            asking.on("upgrade", () => resolve("upgraded"));
            asking.on("response", (answer) => resolve(`answered ${answer.statusCode}`));
            asking.on("error", () => resolve("refused"));
            asking.end();
        });
        expect(outcome).toBe("refused");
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

    /*
     * The palette is the product's, transcribed (see `setup-page.ts`). It was a set of invented hexes
     * — an indigo where the brand is blue, its own greys, a smaller radius — so the first window an
     * installation ever draws visibly belonged to a different application than the sign-in screen it
     * hands over to a second later. This is the cheap half of that guarantee: nothing here can tell
     * whether the values *match* `index.css`, but it can tell that the page stopped carrying a
     * palette of its own.
     */
    it("draws itself in the product's own tokens", async () => {
        const html = await (await withSecret("/__setup")).text();
        expect(html).toContain("--radius: 0.625rem");
        expect(html).toContain("--background: oklch(1 0 0)");
        expect(html).toContain("--brand: oklch(0.55 0.24 260)");
        // The dark half is a media query here and a class in the shell, because on this page there is
        // no account yet to have chosen one.
        expect(html).toContain("prefers-color-scheme: dark");
        expect(html).not.toMatch(/#4f46e5|#18181b|#71717a/);
    });

    it("asks, when the build knew nothing about an instance", async () => {
        const html = await (await withSecret("/__setup")).text();
        expect(html).not.toContain(' value="https://');
    });
});

/**
 * What an installer built for one instance starts out knowing (ADR 0101).
 *
 * The address is a fact the build had — the installer is published to that instance and downloaded
 * from it — so asking for it back is asking a question whose answer we know.
 */
describe("the first-run page, built for an instance", () => {
    async function pageFor(setup: SetupDefaults): Promise<string> {
        const built = new LocalOrigin({ session, shell, log, setup });
        const there = await built.start();
        try {
            const response = await fetch(`http://127.0.0.1:${there.port}/__setup`, {
                headers: { [launchHeader]: there.secret }
            });
            return await response.text();
        } finally {
            await built.stop();
        }
    }

    it("opens with the address already in the field", async () => {
        expect(await pageFor({ url: "https://note.example.org" })).toContain('value="https://note.example.org"');
    });

    /*
     * The value goes into an attribute, and a build script is exactly the kind of input that is
     * trusted right up until somebody pastes something odd into it.
     */
    it("escapes what it was given rather than closing the attribute", async () => {
        const html = await pageFor({ url: 'https://x/"><script>alert(1)</script>' });
        expect(html).not.toContain("<script>alert(1)</script>");
        expect(html).toContain("&quot;&gt;&lt;script&gt;");
    });
});

/**
 * The page an app with a refused server opens on (audit L14). The defaults are read per request
 * rather than at construction, because an app that is given a good address stops being one with a
 * refused one.
 */
describe("the first-run page, for a server this app refuses", () => {
    it("says why it is showing, and offers the same address over https", async () => {
        let defaults: SetupDefaults = {};
        const built = new LocalOrigin({ session, shell, log, setup: () => defaults });
        const there = await built.start();
        try {
            const page = async (): Promise<string> =>
                await (
                    await fetch(`http://127.0.0.1:${there.port}/__setup`, {
                        headers: { [launchHeader]: there.secret }
                    })
                ).text();

            expect(await page()).not.toContain("plain http");
            defaults = { url: "https://note.example.org", notice: "This app was connected over plain http." };
            const html = await page();
            expect(html).toContain("This app was connected over plain http.");
            expect(html).toContain('value="https://note.example.org"');
        } finally {
            await built.stop();
        }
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
     * **A write with no body goes upstream with no body** (2553250509). Whether a body is forwarded
     * is the request's question — `content-length` and `transfer-encoding` — and not the method's:
     * `POST /api/auth/refresh` and every write whose parameters are in its path send none, and a
     * server is entitled to refuse a body it is told nothing about with 415.
     */
    it("forwards a bodiless POST or DELETE without a body, never chunked", async () => {
        for (const [path, method] of [
            ["/api/auth/refresh", "POST"],
            ["/api/containers/01-bodiless/move", "POST"],
            ["/api/containers/01-bodiless", "DELETE"]
        ] as const) {
            const response = await withSecret(path, { method });
            expect(response.status, `${method} ${path}`).toBe(200);
            const forwarded = seen.at(-1);
            expect(forwarded, `${method} ${path}`).toMatchObject({ url: path, method, body: "" });
            expect(forwarded?.transferEncoding, `${method} ${path}`).toBeUndefined();
            expect(forwarded?.contentLength ?? "0", `${method} ${path}`).toBe("0");
        }
    });

    /**
     * The same rule on the socket's leg (ADR 0138), where it is visible without a gateway: the
     * caller is handed no body at all for a bodiless write — not an empty one read off a stream that
     * was never going to carry anything — and the bytes of a write that has them.
     */
    it("hands the socket no body for a bodiless write, and the body of one that has it", async () => {
        const handed: { method: string; path: string; body: string | undefined }[] = [];
        const own = new LocalOrigin({
            session: (() => {
                const separate = new Session(join(dir, "socket-leg.json"), box, log);
                separate.setServerUrl(upstreamUrl);
                return separate;
            })(),
            shell,
            log,
            upstream: async (method, target, _headers, body) => {
                handed.push({
                    method,
                    path: target.pathname,
                    body: body === undefined ? undefined : Buffer.from(body).toString("utf8")
                });
                // Not carried: the origin fetches it, as it does when the socket is down.
                return undefined;
            }
        });
        const leg = await own.start();
        try {
            const ask = (path: string, init: RequestInit) =>
                fetch(`http://127.0.0.1:${leg.port}${path}`, {
                    ...init,
                    headers: { ...(init.headers ?? {}), [launchHeader]: leg.secret }
                });
            const id = "01a00000-0000-7000-8000-00000000b0d1";
            expect((await ask(`/api/containers/${id}/restore`, { method: "POST" })).status).toBe(200);
            expect((await ask(`/api/containers/${id}`, { method: "DELETE" })).status).toBe(200);
            expect(
                (
                    await ask(`/api/containers/${id}/move`, {
                        method: "POST",
                        headers: { "content-type": "application/json" },
                        body: '{"parentId":null}'
                    })
                ).status
            ).toBe(200);
        } finally {
            await own.stop();
        }
        expect(handed).toEqual([
            { method: "POST", path: "/api/containers/01a00000-0000-7000-8000-00000000b0d1/restore", body: undefined },
            { method: "DELETE", path: "/api/containers/01a00000-0000-7000-8000-00000000b0d1", body: undefined },
            {
                method: "POST",
                path: "/api/containers/01a00000-0000-7000-8000-00000000b0d1/move",
                body: '{"parentId":null}'
            }
        ]);
        // And what the fetch it fell back to sent: the move's body, intact.
        expect(seen.at(-1)).toMatchObject({ method: "POST", body: '{"parentId":null}' });
    });

    it("still forwards the body of a write that has one, sized or chunked", async () => {
        const sized = await withSecret("/api/containers", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: '{"name":"x"}'
        });
        expect(sized.status).toBe(200);
        expect(seen.at(-1)).toMatchObject({ method: "POST", body: '{"name":"x"}' });

        // A window streaming a body it has no length for: `transfer-encoding: chunked`, no length.
        const status = await new Promise<number>((resolve, reject) => {
            const asking = request(
                {
                    host: "127.0.0.1",
                    port: running.port,
                    path: "/api/blobs/streamed",
                    method: "PUT",
                    headers: { [launchHeader]: running.secret, "content-type": "application/octet-stream" }
                },
                (answer) => {
                    answer.resume();
                    resolve(answer.statusCode ?? 0);
                }
            );
            asking.on("error", reject);
            asking.write("first,");
            asking.end("second");
        });
        expect(status).toBe(200);
        expect(seen.at(-1)).toMatchObject({ url: "/api/blobs/streamed", method: "PUT", body: "first,second" });
    });

    /**
     * A file the copy does not hold, saved by the Android app: its notification's bar is the length
     * the server gave, which survives the proxy whenever the body is passed on byte for byte — and
     * only then, since a decoded body is longer than the length of the compressed one.
     */
    it("passes a file's length on when it did not decode the body, and only then", async () => {
        const plain = await withSecret("/api/blobs/plain/content");
        expect(plain.headers.get("content-length")).toBe("100000");
        expect((await plain.arrayBuffer()).byteLength).toBe(100_000);

        const packed = await withSecret("/api/blobs/packed/content");
        expect(packed.headers.get("content-encoding")).toBeNull();
        expect(packed.headers.get("content-length")).toBeNull();
        expect((await packed.arrayBuffer()).byteLength).toBe(100_000);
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
     * **The probe goes out even when the window has nothing real to say hello with** (ADR 0002).
     *
     * A window the app signed in itself holds a placeholder token, and anything carrying one is
     * answered from the copy rather than forwarded — forwarding an invented credential is how a fast
     * launch used to sign somebody out. `/api/health` is the exception, and it has to be: it is the
     * only request a settled window makes, the platform answers it without looking at a credential,
     * and it is how the app learns there is a server again. Without the exception the three facts
     * close into a circle — no real token, so nothing is forwarded; nothing forwarded, so the server
     * is never found; the server never found, so no real token — and the app sits offline with the
     * server up, answering its own 503 every four seconds. That is what it did for five minutes in
     * front of a reporter, and `e2e-offline` is the only other place it shows.
     */
    it("forwards the reachability probe past an offline token, and nothing else", async () => {
        const offline = { authorization: `Bearer ${offlineTokenPrefix}whatever` };

        const probe = await withSecret("/api/health", { headers: offline });
        expect(probe.status).toBe(200);
        expect(seen.at(-1)?.url).toBe("/api/health");

        // Refused rather than answered: this process did not mint that token (M11), and either way the
        // read is not forwarded.
        const read = await withSecret("/api/containers/roots", { headers: offline });
        expect(read.status).toBe(401);
        // Still the probe: the read never reached the fake server at all.
        expect(seen.at(-1)?.url).toBe("/api/health");
    });

    /**
     * The credential a navigation cannot carry (ADR 0005, ADR 0101).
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

describe("server timing on a forwarded answer", () => {
    it("adds this machine's wait on the server beside the server's own", () => {
        expect(withTiming("app;dur=12.0", "upstream", 431.27)).toBe("app;dur=12.0, upstream;dur=431.3");
        expect(withTiming(undefined, "upstream", 5)).toBe("upstream;dur=5.0");
        expect(withTiming(["a;dur=1", "b;dur=2"], "upstream", 3)).toBe("a;dur=1, b;dur=2, upstream;dur=3.0");
    });

    /**
     * An answer out of the copy carried no timing at all, so a slow one in an exported open could not
     * say whether the copy was slow or this machine was busy (2026-10-19).
     */
    it("says how long every answer was here, and how much of that the loop was held", async () => {
        const forwarded = await withSecret("/api/containers/roots");
        const timing = forwarded.headers.get("server-timing") ?? "";
        expect(timing).toMatch(/upstream;dur=[\d.]+/);
        expect(timing).toMatch(/local;dur=[\d.]+/);
        expect(timing).toMatch(/stalled;dur=[\d.]+/);

        const shell = await withSecret("/");
        expect(shell.headers.get("server-timing")).toMatch(
            /^local;dur=[\d.]+, stalled;dur=[\d.]+, prior;dur=[\d.]+, busy;dur=[\d.]+, db;dur=[\d.]+, db-run;dur=[\d.]+, db-ahead;dur=[\d.]+, db-bg;dur=[\d.]+, db-bg-max;dur=[\d.]+, db-deliver;dur=[\d.]+$/
        );
    });
});
