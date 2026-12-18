import { fastify } from "fastify";
import { describe, expect, it } from "vitest";
import { acceptEmptyBodies } from "../src/http/server.js";

/*
 * A request with no body has no media type to be wrong about (`http/server.ts`).
 *
 * The case that matters is `POST /api/auth/refresh` and every other bodiless write: sent with no
 * `content-type`, and refused 415 by Fastify's default parser resolution before the route is
 * reached. Whether that happens depends on the proxy in front — one that buffers the body sends
 * `Content-Length: 0`, which Fastify reads as no body; one that streams sends chunked and the
 * refusal fires — so the behaviour is pinned here rather than left to whatever is deployed.
 */
async function app(): Promise<ReturnType<typeof fastify>> {
    const server = fastify();
    acceptEmptyBodies(server);
    server.post("/echo", async (request) => ({ body: request.body ?? null }));
    await server.ready();
    return server;
}

describe("a body-less request", () => {
    it("is routed when nothing says what its body is", async () => {
        const server = await app();
        const answer = await server.inject({ method: "POST", url: "/echo" });
        expect(answer.statusCode).toBe(200);
        expect(answer.json()).toEqual({ body: null });
        await server.close();
    });

    it("is routed when its content type is one no parser reads", async () => {
        const server = await app();
        const answer = await server.inject({
            method: "POST",
            url: "/echo",
            headers: { "content-type": "application/octet-stream" },
            payload: ""
        });
        expect(answer.statusCode).toBe(200);
        expect(answer.json()).toEqual({ body: null });
        await server.close();
    });

    it("is still a 415 once it carries bytes", async () => {
        const server = await app();
        const answer = await server.inject({
            method: "POST",
            url: "/echo",
            headers: { "content-type": "application/octet-stream" },
            payload: "x"
        });
        expect(answer.statusCode).toBe(415);
        await server.close();
    });

    it("is refused over a real socket, not by closing it", async () => {
        // `inject` never opens a socket, so it cannot tell a 415 from a connection reset -- and the
        // first version of this parser destroyed the request stream, which reset the connection and
        // reached the caller as a 503 from the gateway in front. A real listener is the only way to
        // see the difference.
        const server = await app();
        await server.listen({ port: 0, host: "127.0.0.1" });
        const address = server.addresses()[0];
        try {
            const answer = await fetch(`http://127.0.0.1:${address?.port}/echo`, {
                method: "POST",
                headers: { "content-type": "application/octet-stream" },
                body: "x"
            });
            expect(answer.status).toBe(415);
        } finally {
            await server.close();
        }
    });

    it("leaves a JSON body to the parser that knows it", async () => {
        const server = await app();
        const answer = await server.inject({
            method: "POST",
            url: "/echo",
            headers: { "content-type": "application/json" },
            payload: JSON.stringify({ hello: "there" })
        });
        expect(answer.statusCode).toBe(200);
        expect(answer.json()).toEqual({ body: { hello: "there" } });
        await server.close();
    });
});
