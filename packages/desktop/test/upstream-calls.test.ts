import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { launchHeader } from "../src/origin.js";
import { App, FakeServer, Win, reservePort, until } from "./harness/peers.js";
import { tempDir } from "./harness/tmp.js";

/**
 * A window's container operations cross the network on the app's socket (ADR 0138).
 *
 * The window asks this machine's origin over HTTP, as it always has — that is what the copy answers
 * and the outbox keeps. What is checked here is the leg behind it: a container operation the origin
 * has to send to the server is a frame on the gateway's socket, not a `fetch`, and the courier's
 * replay of one is too. Everything else — a file, an account that is not the socket's — is still
 * fetched, and the fake server says which way each call came.
 */

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
/** Shaped like an access token, which is all the origin reads of it: whose it is. */
const tokenFor = (sub: string): string => `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub })}.signature`;

const person = tokenFor("01a00000-0000-7000-8000-00000000a11c");
const somebodyElse = tokenFor("01a00000-0000-7000-8000-0000000000b0");
const containerId = "01a00000-0000-7000-8000-00000000c0de";

let server: FakeServer;
let app: App;
let window: Win | undefined;

beforeEach(async () => {
    const port = await reservePort();
    server = new FakeServer(port);
    await server.start();
    app = await App.launch(tempDir("note-upstream-"), `http://127.0.0.1:${port}`);
    window = await Win.open(app, person);
    await until(() => app.gateway.online, "the app to be welcomed by the server");
});

afterEach(async () => {
    window?.socket.close();
    await app.quit();
    await server.stop();
});

async function ask(method: string, path: string, body?: unknown, token = person): Promise<Response> {
    return fetch(`http://127.0.0.1:${app.port}${path}`, {
        method,
        headers: {
            [launchHeader]: app.secret,
            authorization: `Bearer ${token}`,
            ...(body !== undefined && { "content-type": "application/json" })
        },
        ...(body !== undefined && { body: JSON.stringify(body) })
    });
}

describe("a container operation from a window", () => {
    it("goes to the server on the socket, and its answer comes back as the route's", async () => {
        const answer = await ask("POST", `/api/containers/${containerId}/copy`, { parentId: containerId });

        expect(answer.status).toBe(200);
        expect(await answer.json()).toEqual({ id: "answered" });
        expect(server.calls).toEqual([
            {
                method: "POST",
                path: `/api/containers/${containerId}/copy`,
                key: null,
                body: { parentId: containerId },
                via: "socket"
            }
        ]);
    });

    it("sends a structural change the origin makes itself on the socket too", async () => {
        const answer = await ask("PATCH", `/api/containers/${containerId}`, { title: "Renamed" });

        expect(answer.status).toBe(200);
        expect(server.calls.map((call) => [call.method, call.path, call.via])).toEqual([
            ["PATCH", `/api/containers/${containerId}`, "socket"]
        ]);
    });

    it("asks the server a read the copy cannot answer on the socket", async () => {
        const answer = await ask("GET", `/api/containers/${containerId}/children?limit=200`);

        expect(answer.status).toBe(200);
        expect(server.reads.map((call) => [call.path, call.via])).toEqual([
            [`/api/containers/${containerId}/children?limit=200`, "socket"]
        ]);
    });

    it("answers a refusal before anything ran with the status the route would have given", async () => {
        server.refuseOperationsWith = "forbidden";
        const answer = await ask("DELETE", `/api/containers/${containerId}/acl/me`);

        expect(answer.status).toBe(403);
        expect(((await answer.json()) as { error: { code: string } }).error.code).toBe("forbidden");
        // And it was not fetched instead: a refusal is an answer, not a reason to try another way.
        expect(server.calls).toEqual([]);
    });

    it("fetches what the socket does not carry, and a call made as somebody else", async () => {
        await ask("PATCH", `/api/blobs/${containerId}`, { safety: "safe" });
        await ask("POST", `/api/containers/${containerId}/copy`, { parentId: containerId }, somebodyElse);

        expect(server.calls.map((call) => [call.path, call.via])).toEqual([
            [`/api/blobs/${containerId}`, "http"],
            [`/api/containers/${containerId}/copy`, "http"]
        ]);
    });
});

describe("a socket that is not up", () => {
    /**
     * The Android app back from the background: its socket was dropped while it slept and the server
     * refuses the token it dials with, while HTTP — carrying the window's fresh bearer — reaches the
     * server at once. A tapped notification's container, not yet in the copy, was answered 503 here
     * (2026-11-24), and the shell said it was no longer available.
     */
    beforeEach(async () => {
        server.refuseHellos = true;
        server.dropSockets();
        await until(() => !app.gateway.online, "the app's socket to be down");
    });

    it("fetches a read the copy cannot answer instead of failing it", async () => {
        const answer = await ask("GET", `/api/containers/batch?ids=${containerId}`);

        expect(answer.status).toBe(200);
        expect(server.reads.map((call) => [call.path, call.via])).toEqual([
            [`/api/containers/batch?ids=${containerId}`, "http"]
        ]);
    });

    it("fetches a write too", async () => {
        const answer = await ask("PATCH", `/api/containers/${containerId}`, { title: "Renamed" });

        expect(answer.status).toBe(200);
        expect(server.calls.map((call) => [call.path, call.via])).toEqual([[`/api/containers/${containerId}`, "http"]]);
    });

    it("asks nothing while the socket is held down on purpose", async () => {
        app.gateway.hold(true);

        const answer = await ask("GET", `/api/containers/batch?ids=${containerId}`);

        expect(answer.status).toBe(503);
        expect(server.reads).toEqual([]);
    });
});

describe("the copy's walk", () => {
    /**
     * The walk reads through the origin's `warm` and paces itself by the budget the answer states.
     * Over HTTP that is three headers; on the socket it is the frame's `rate`, handed back as the same
     * three headers so the walk cannot tell which it was.
     */
    it("reads on the socket, and hears what is left of the budget", async () => {
        // A window's request is what hands the origin a bearer to walk with.
        await ask("GET", `/api/containers/${containerId}`);

        const answer = await app.origin.warm("/api/containers/all?limit=10");

        expect(answer?.status).toBe(200);
        expect(answer?.rate).toEqual(server.rate);
        expect(server.reads.at(-1)).toMatchObject({ path: "/api/containers/all?limit=10", via: "socket" });
    });

    it("takes a refusal for the budget as the 429 it waits out, with when to ask again", async () => {
        await ask("GET", `/api/containers/${containerId}`);
        server.refuseOperationsWith = "rate_limited";

        const answer = await app.origin.peek(`/api/containers/changes?since=5&limit=500`);

        expect(answer?.status).toBe(429);
        expect(answer?.rate).toEqual(server.rate);
    });

    it("still fetches a file's bytes", async () => {
        await ask("GET", `/api/containers/${containerId}`);

        await app.origin.peek(`/api/blobs/${containerId}/content?containerId=${containerId}`);

        expect(server.reads.at(-1)).toMatchObject({ via: "http" });
    });
});

describe("the outbox", () => {
    it("delivers a queued container operation on the socket, with its key", async () => {
        const queued = app.outbox.add({
            method: "POST",
            path: "/api/containers",
            payload: { id: containerId, type: "directory", parentId: containerId, title: "Made offline" },
            label: "Made offline",
            containerId
        });

        await app.courier.drain();

        expect(server.calls).toEqual([
            {
                method: "POST",
                path: "/api/containers",
                key: queued.key,
                body: { id: containerId, type: "directory", parentId: containerId, title: "Made offline" },
                via: "socket"
            }
        ]);
        expect(app.outbox.pending()).toEqual([]);
    });
});
