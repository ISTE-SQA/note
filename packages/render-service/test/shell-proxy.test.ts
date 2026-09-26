import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pageUrl, ShellProxy } from "../src/shell-proxy.js";

/**
 * The loopback origin the export page is loaded from (ADR 0006), against two fake upstreams that
 * record what reached them. The upgrade half is exercised with a raw socket rather than a WebSocket
 * library: what is under test is that bytes cross in both directions once the upstream says 101.
 */

interface Seen {
    method: string;
    url: string;
    host: string | undefined;
    body: string;
    headers: IncomingHttpHeaders;
}

function upstream(name: string, seen: Seen[]): Server {
    const server = createServer((req, res) => {
        let body = "";
        req.on("data", (chunk: Buffer) => (body += chunk.toString()));
        req.on("end", () => {
            seen.push({
                method: req.method ?? "",
                url: req.url ?? "",
                host: req.headers.host,
                body,
                headers: req.headers
            });
            res.writeHead(200, { "content-type": "text/plain", "x-upstream": name });
            res.end(`${name}:${req.url}`);
        });
    });
    server.on("upgrade", (req, socket) => {
        seen.push({ method: "UPGRADE", url: req.url ?? "", host: req.headers.host, body: "", headers: req.headers });
        socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
        socket.pipe(socket);
    });
    return server;
}

async function listen(server: Server): Promise<string> {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function fetchText(url: string, init?: RequestInit): Promise<{ status: number; text: string; headers: Headers }> {
    const response = await fetch(url, init);
    return { status: response.status, text: await response.text(), headers: response.headers };
}

/** A raw request line through the proxy, answering the first header block and the socket it came on. */
async function rawUpgrade(origin: string, path: string): Promise<{ head: string; socket: Socket }> {
    const { port } = new URL(origin);
    const socket = connect(Number(port), "127.0.0.1");
    socket.write(
        `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`
    );
    const head = await new Promise<string>((resolve, reject) => {
        let buffered = "";
        const onData = (chunk: Buffer): void => {
            buffered += chunk.toString();
            const end = buffered.indexOf("\r\n\r\n");
            if (end >= 0) {
                socket.off("data", onData);
                resolve(buffered.slice(0, end));
            }
        };
        socket.on("data", onData);
        socket.on("error", reject);
        socket.on("close", () => resolve(buffered));
    });
    return { head, socket };
}

describe("ShellProxy", () => {
    const log = pino({ level: "silent" });
    let apiSeen: Seen[];
    let shellSeen: Seen[];
    let api: Server;
    let shell: Server;
    let apiOrigin: string;
    let shellOrigin: string;
    let proxy: ShellProxy;
    let origin: string;

    beforeEach(async () => {
        apiSeen = [];
        shellSeen = [];
        api = upstream("api", apiSeen);
        shell = upstream("shell", shellSeen);
        apiOrigin = await listen(api);
        shellOrigin = await listen(shell);
        proxy = new ShellProxy({ api: apiOrigin, shell: shellOrigin }, log);
        origin = await proxy.start();
    });

    afterEach(async () => {
        await proxy.close();
        api.closeAllConnections();
        shell.closeAllConnections();
        await new Promise((resolve) => api.close(resolve));
        await new Promise((resolve) => shell.close(resolve));
    });

    it("listens on loopback", () => {
        expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    });

    it("sends the export page and its assets to the shell, with the query intact", async () => {
        const page = await fetchText(`${origin}/export/abc?type=application%2Fpdf&token=t0k`);
        expect(page.text).toBe("shell:/export/abc?type=application%2Fpdf&token=t0k");
        await fetchText(`${origin}/assets/index-123.js`);
        expect(shellSeen.map((entry) => entry.url)).toEqual([
            "/export/abc?type=application%2Fpdf&token=t0k",
            "/assets/index-123.js"
        ]);
        expect(shellSeen[0]!.host).toBe(new URL(shellOrigin).host);
        expect(apiSeen).toEqual([]);
    });

    it("sends /api to the platform, carrying method, body and authorization", async () => {
        const answer = await fetchText(`${origin}/api/containers/x/export`, {
            method: "POST",
            headers: { authorization: "Bearer abc", "content-type": "application/json" },
            body: JSON.stringify({ mimeType: "text/calendar" })
        });
        expect(answer.status).toBe(200);
        expect(answer.headers.get("x-upstream")).toBe("api");
        expect(apiSeen).toHaveLength(1);
        expect(apiSeen[0]).toMatchObject({
            method: "POST",
            url: "/api/containers/x/export",
            host: new URL(apiOrigin).host,
            body: '{"mimeType":"text/calendar"}'
        });
        expect(apiSeen[0]!.headers.authorization).toBe("Bearer abc");
        expect(shellSeen).toEqual([]);
    });

    it("does not send a path that only starts with the letters api to the platform", async () => {
        await fetchText(`${origin}/apiary`);
        expect(shellSeen.map((entry) => entry.url)).toEqual(["/apiary"]);
        expect(apiSeen).toEqual([]);
    });

    it.each(["/api/internal", "/api/internal/render/jobs/1", "/api//internal/render/jobs/1", "/api/%69nternal/x"])(
        "refuses %s without reaching either upstream",
        async (path) => {
            const answer = await fetchText(`${origin}${path}`);
            expect(answer.status).toBe(404);
            expect(apiSeen).toEqual([]);
            expect(shellSeen).toEqual([]);
        }
    );

    it("refuses a dot-segment walk into /api/internal", async () => {
        // `fetch` would normalise this itself, so it goes out on a raw request.
        const status = await new Promise<number>((resolve, reject) => {
            const { port } = new URL(origin);
            const req = request({ host: "127.0.0.1", port, path: "/api/x/../internal/render/jobs/1" }, (res) => {
                res.resume();
                resolve(res.statusCode ?? 0);
            });
            req.on("error", reject);
            req.end();
        });
        expect(status).toBe(404);
        expect(apiSeen).toEqual([]);
    });

    it("pipes an upgrade under /api both ways", async () => {
        const { head, socket } = await rawUpgrade(origin, "/api/ws");
        try {
            expect(head.split("\r\n")[0]).toBe("HTTP/1.1 101 Switching Protocols");
            expect(apiSeen[0]).toMatchObject({ method: "UPGRADE", url: "/api/ws", host: new URL(apiOrigin).host });
            expect(apiSeen[0]!.headers.upgrade).toBe("websocket");

            const echoed = new Promise<string>((resolve) =>
                socket.once("data", (chunk: Buffer) => resolve(chunk.toString()))
            );
            socket.write("ping");
            expect(await echoed).toBe("ping");
        } finally {
            socket.destroy();
        }
    });

    it("refuses an upgrade outside /api", async () => {
        const { head, socket } = await rawUpgrade(origin, "/export/abc");
        socket.destroy();
        expect(head).toMatch(/^HTTP\/1\.1 404/);
        expect(shellSeen).toEqual([]);
        expect(apiSeen).toEqual([]);
    });

    it("answers 502 when an upstream is not there", async () => {
        const deadProxy = new ShellProxy({ api: "http://127.0.0.1:9", shell: shellOrigin }, log);
        const deadOrigin = await deadProxy.start();
        try {
            expect((await fetchText(`${deadOrigin}/api/auth/me`)).status).toBe(502);
        } finally {
            await deadProxy.close();
        }
    });

    it("closes with a socket still open", async () => {
        const { socket } = await rawUpgrade(origin, "/api/ws");
        const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
        await proxy.close();
        await closed;
    });
});

describe("pageUrl", () => {
    it("moves the job's page onto the loopback origin, keeping the path, the token and the fragment", () => {
        expect(
            pageUrl("https://note.cluster6.internal/export/abc?type=image%2Fpng&token=t0k#x", "http://127.0.0.1:4101")
        ).toBe("http://127.0.0.1:4101/export/abc?type=image%2Fpng&token=t0k#x");
    });
});
