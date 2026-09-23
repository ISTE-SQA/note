import { Readable } from "node:stream";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { acceptsEncodingHeader, chooseEncoding, mayCompress, registerTransport } from "../src/http/transport.js";

const browser = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0 Safari/537.36";
const electron =
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) note/1.0.21 Chrome/138 Electron/38.0.0 Safari/537.36";
const android =
    "Mozilla/5.0 (Linux; Android 14; Pixel 7 Build/AP2A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/151 Mobile Safari/537.36 NoteAndroid/1.0.1";

const big = {
    rows: Array.from({ length: 200 }, (_, i) => ({ id: i, title: `Row number ${i}`, config: { unread: 0 } }))
};

async function app() {
    const server = Fastify();
    registerTransport(server);
    server.get("/json", async () => big);
    server.get("/small", async () => ({ ok: true }));
    server.get("/stream", async (_request, reply) => {
        reply.header("content-type", "text/plain");
        return reply.send(Readable.from([JSON.stringify(big)]));
    });
    server.get("/png", async (_request, reply) => {
        reply.header("content-type", "image/png");
        return reply.send(Buffer.alloc(4096, 7));
    });
    await server.ready();
    return server;
}

describe("who is sent a compressed body", () => {
    it("is a browser, or a client that says it decodes before forwarding", () => {
        expect(mayCompress({ "user-agent": browser })).toBe(true);
        expect(mayCompress({ "user-agent": "node", [acceptsEncodingHeader]: "1" })).toBe(true);
    });

    it("is never the desktop or Android window, whose proxy forwarded the encoding with a decoded body", () => {
        expect(mayCompress({ "user-agent": electron })).toBe(false);
        expect(mayCompress({ "user-agent": android })).toBe(false);
    });

    it("is not a script, a service or an old app's own fetch", () => {
        expect(mayCompress({ "user-agent": "node" })).toBe(false);
        expect(mayCompress({ "user-agent": "curl/8.5.0" })).toBe(false);
        expect(mayCompress({})).toBe(false);
    });

    it("prefers brotli, falls back to gzip, and honours q=0", () => {
        expect(chooseEncoding({ "user-agent": browser, "accept-encoding": "gzip, deflate, br, zstd" })).toBe("br");
        expect(chooseEncoding({ "user-agent": browser, "accept-encoding": "gzip, deflate" })).toBe("gzip");
        expect(chooseEncoding({ "user-agent": browser, "accept-encoding": "br;q=0, gzip" })).toBe("gzip");
        expect(chooseEncoding({ "user-agent": browser, "accept-encoding": "identity" })).toBeUndefined();
    });
});

describe("the transport hook", () => {
    it("compresses JSON for a browser, and it decodes to the same thing", async () => {
        const server = await app();
        const answer = await server.inject({
            url: "/json",
            headers: { "user-agent": browser, "accept-encoding": "br, gzip" }
        });
        expect(answer.headers["content-encoding"]).toBe("br");
        expect(JSON.parse(brotliDecompressSync(answer.rawPayload).toString())).toEqual(big);
        expect(answer.headers.vary).toContain("accept-encoding");
    });

    it("sends the desktop window exactly what it was sent before", async () => {
        const server = await app();
        const answer = await server.inject({
            url: "/json",
            headers: { "user-agent": electron, "accept-encoding": "br, gzip" }
        });
        expect(answer.headers["content-encoding"]).toBeUndefined();
        expect(answer.json()).toEqual(big);
    });

    it("answers 304 with no body when the caller already has it", async () => {
        const server = await app();
        const first = await server.inject({ url: "/json", headers: { "user-agent": "node" } });
        const etag = first.headers.etag as string;
        expect(etag).toMatch(/^W\/"/);
        expect(first.headers["cache-control"]).toBe("private, no-cache");
        const again = await server.inject({ url: "/json", headers: { "user-agent": "node", "if-none-match": etag } });
        expect(again.statusCode).toBe(304);
        expect(again.rawPayload.length).toBe(0);
    });

    it("answers in full when what the caller has is out of date", async () => {
        const server = await app();
        const answer = await server.inject({ url: "/json", headers: { "if-none-match": 'W/"something-else"' } });
        expect(answer.statusCode).toBe(200);
        expect(answer.json()).toEqual(big);
    });

    it("gzips a stream, and leaves small bodies and pictures alone", async () => {
        const server = await app();
        const stream = await server.inject({
            url: "/stream",
            headers: { "user-agent": browser, "accept-encoding": "gzip" }
        });
        expect(stream.headers["content-encoding"]).toBe("gzip");
        expect(JSON.parse(gunzipSync(stream.rawPayload).toString())).toEqual(big);

        const small = await server.inject({
            url: "/small",
            headers: { "user-agent": browser, "accept-encoding": "br" }
        });
        expect(small.headers["content-encoding"]).toBeUndefined();
        const png = await server.inject({ url: "/png", headers: { "user-agent": browser, "accept-encoding": "br" } });
        expect(png.headers["content-encoding"]).toBeUndefined();
    });
});
