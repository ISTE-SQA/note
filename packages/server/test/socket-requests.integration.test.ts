import { sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket as Ws } from "ws";
import { hashPassword } from "../src/auth/passwords.js";
import { signRenderToken } from "../src/auth/tokens.js";
import { loadConfig, type Config } from "../src/config.js";
import type { ContainerService } from "../src/containers/service.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { identities, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";

/**
 * Container operations over the socket (ADR 0138).
 *
 * Three claims. That an operation sent as a frame is the *same* operation — same schema, same ACL,
 * same status and the same JSON as the HTTP route it stands for, because both call one entry in
 * `http/operations.ts` rather than restating it. That the transport's own concerns — entity tags,
 * pieces, the render token's narrowing, a request sent behind its hello — hold. And the invariant a
 * client's retry depends on: **an `error` frame means nothing ran, a `response` means it did**,
 * refusal included. A server that broke that rule would have clients making some writes twice, and
 * nothing else in the system would notice.
 */

const prefix = `sockreq-${Date.now()}`;
const password = "test-password-not-secret";

let config: Config;
let app: App;
let db: Database;
let close: () => Promise<void>;
let containers: ContainerService;
let port = 0;

const owner = { id: uuidv7(), email: `${prefix}-owner@example.test`, token: "" };
const stranger = { id: uuidv7(), email: `${prefix}-stranger@example.test`, token: "" };
let rootId = "";

beforeAll(async () => {
    config = loadConfig({
        ...process.env,
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        AUTH_SECRET: "test-secret-that-is-long-enough-for-the-checks",
        DATABASE_URL: process.env.DATABASE_URL ?? "postgres://note:note@127.0.0.1:5432/note"
    } as NodeJS.ProcessEnv);

    const owned = createDatabase(config);
    db = owned.db;
    close = owned.close;
    app = await buildApp(config, { db });
    containers = app.server.containerService;

    for (const user of [owner, stranger]) {
        await db.insert(users).values({
            id: user.id,
            email: user.email,
            displayName: user.email,
            role: "member",
            passwordHash: await hashPassword(password)
        });
        await db.insert(identities).values({ id: uuidv7(), userId: user.id, provider: "local", subject: user.id });
        await containers.ensureUserRoot(user.id);
        const login = await app.server.inject({
            method: "POST",
            url: "/api/auth/login",
            payload: { email: user.email, password }
        });
        user.token = login.json().accessToken as string;
    }
    rootId = (await containers.ensureUserRoot(owner.id)).id;

    // A real listener: `inject` cannot upgrade a connection, and the upgrade is what is being tested.
    await app.server.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.server.address();
    port = typeof address === "object" && address ? address.port : 0;
});

afterAll(async () => {
    if (db) {
        const ids = sql`(select id from "user" where email like ${`${prefix}%`})`;
        const removalIds = sql`(select id from container where owner_id in ${ids})`;
        await db.execute(sql`delete from container where owner_id in ${ids}`);
        await db.execute(sql`delete from container_removal where container_id in ${removalIds}`);
        await db.execute(sql`delete from session where user_id in ${ids}`);
        await db.execute(sql`delete from identity where user_id in ${ids}`);
        await db.execute(sql`delete from "user" where email like ${`${prefix}%`}`);
    }
    await app?.close();
    await close?.();
});

interface Frame {
    channel?: string;
    type?: string;
    replyTo?: string;
    status?: number;
    code?: string;
    body?: unknown;
    text?: string;
    etag?: string;
    rate?: { limit: number; remaining: number; resetSeconds: number };
}

interface Client {
    frames: Frame[];
    send: (frame: unknown) => void;
    ask: (frame: Record<string, unknown>) => Promise<Frame>;
    answered: (id: string) => Frame | undefined;
    close: () => void;
}

async function connect(token: string): Promise<Client> {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/ws`);
    const frames: Frame[] = [];

    await new Promise<void>((resolve, reject) => {
        socket.addEventListener("error", () => reject(new Error("socket error")));
        socket.addEventListener("open", () => {
            socket.send(
                JSON.stringify({
                    channel: "system",
                    type: "hello",
                    accessToken: token,
                    clientId: `test-${Math.random().toString(36).slice(2, 10)}`
                })
            );
        });
        socket.addEventListener("message", (event: MessageEvent) => {
            if (typeof event.data !== "string") {
                return;
            }
            const frame = JSON.parse(event.data) as Frame;
            if (frame.type === "welcome") {
                resolve();
            }
            frames.push(frame);
        });
        setTimeout(() => reject(new Error("handshake timed out")), 5000);
    });

    // The frame that settles a call — a `response` or an `error`, not one of the pieces before it.
    const answered = (id: string) =>
        frames.find((frame) => frame.replyTo === id && (frame.type === "response" || frame.type === "error"));

    return {
        frames,
        send: (frame) => socket.send(JSON.stringify(frame)),
        answered,
        ask: async (frame) => {
            const id = frame.id as string;
            socket.send(JSON.stringify(frame));
            const deadline = Date.now() + 10_000;
            for (;;) {
                const found = answered(id);
                if (found) {
                    return found;
                }
                if (Date.now() > deadline) {
                    throw new Error(`timed out waiting for an answer to ${id}`);
                }
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
        },
        close: () => socket.close()
    };
}

const id = () => `req-${Math.random().toString(36).slice(2, 12)}`;

describe("writes over the socket", () => {
    it("makes the row, and answers the connection that asked", async () => {
        const client = await connect(owner.token);
        try {
            const requestId = id();
            const answer = await client.ask({
                channel: "system",
                type: "request",
                id: requestId,
                op: "containerCreate",
                body: { type: "directory", parentId: rootId, title: "Made over the socket" }
            });

            expect(answer.type).toBe("response");
            expect(answer.replyTo).toBe(requestId);
            expect(answer.status).toBe(201);
            const made = answer.body as { id: string; title: string };
            expect(made.title).toBe("Made over the socket");

            // And it is really there — the frame is the same write, not an acknowledgement of one.
            const read = await app.server.inject({
                method: "GET",
                url: `/api/containers/${made.id}`,
                headers: { authorization: `Bearer ${owner.token}` }
            });
            expect(read.statusCode).toBe(200);
            expect(read.json().title).toBe("Made over the socket");
        } finally {
            client.close();
        }
    });

    it("answers only the socket that asked, and no other of the same account", async () => {
        const asking = await connect(owner.token);
        const watching = await connect(owner.token);
        try {
            const requestId = id();
            await asking.ask({
                channel: "system",
                type: "request",
                id: requestId,
                op: "containerCreate",
                body: { type: "directory", parentId: rootId, title: "For one socket only" }
            });

            /*
             * The second socket belongs to the same person and is subscribed to the same account's
             * changes, so it hears about the container — but a *response* is addressed to a promise
             * on one connection, and broadcasting it is how a second window resolves somebody else's
             * call with an answer it never asked for.
             */
            await new Promise((resolve) => setTimeout(resolve, 500));

            // First that the second socket is genuinely live and on this account, or the assertion
            // below would pass just as well against a connection that had fallen over.
            expect(watching.frames.some((frame) => frame.type === "containerChanged")).toBe(true);
            expect(watching.frames.filter((frame) => frame.type === "response")).toEqual([]);
            expect(watching.answered(requestId)).toBeUndefined();
        } finally {
            asking.close();
            watching.close();
        }
    });

    it("refuses a stranger exactly as the route does", async () => {
        const client = await connect(stranger.token);
        try {
            const answer = await client.ask({
                channel: "system",
                type: "request",
                id: id(),
                op: "containerCreate",
                body: { type: "directory", parentId: rootId, title: "Not yours" }
            });
            // The ACL is the route's, reached through the route: not 200, and not a socket-level
            // refusal either — the same status the identical HTTP call gets.
            const overHttp = await app.server.inject({
                method: "POST",
                url: "/api/containers",
                headers: { authorization: `Bearer ${stranger.token}` },
                payload: { type: "directory", parentId: rootId, title: "Not yours" }
            });
            expect(answer.status).toBe(overHttp.statusCode);
            expect(answer.status).toBeGreaterThanOrEqual(400);
        } finally {
            client.close();
        }
    });

    it("refuses a body the route's schema rejects, and says nothing ran", async () => {
        const client = await connect(owner.token);
        try {
            const answer = await client.ask({
                channel: "system",
                type: "request",
                id: id(),
                op: "containerCreate",
                body: { type: "directory" }
            });
            /*
             * **An `error`, not a 400 `response`** — the distinction the client's fallback rests on.
             * The schema is the route's own object out of `@note/protocol`, so what is rejected here
             * is what the HTTP call rejects; the difference is only that this one can promise the
             * caller nothing happened.
             */
            expect(answer.type).toBe("error");
            expect(answer.code).toBe("bad_request");
        } finally {
            client.close();
        }
    });

    it("refuses an operation with no container, without touching anything", async () => {
        const client = await connect(owner.token);
        try {
            const answer = await client.ask({
                channel: "system",
                type: "request",
                id: id(),
                op: "containerUpdate",
                body: { title: "nowhere" }
            });
            expect(answer.type).toBe("error");
            expect(answer.code).toBe("bad_request");
        } finally {
            client.close();
        }
    });

    it("answers a bodiless delete with a status and nothing else", async () => {
        const made = await containers.create(owner.id, {
            type: "directory",
            parentId: rootId,
            title: "Deleted over the socket"
        });
        const client = await connect(owner.token);
        try {
            const answer = await client.ask({
                channel: "system",
                type: "request",
                id: id(),
                op: "containerDelete",
                params: { id: made.id }
            });
            expect(answer.status).toBe(204);
            expect(answer.body).toBeUndefined();
        } finally {
            client.close();
        }
    });

    it("drops the answer to a cancelled call, and leaves the write it had already done", async () => {
        const client = await connect(owner.token);
        try {
            const requestId = id();
            const title = `Cancelled but written ${Date.now()}`;
            client.send({
                channel: "system",
                type: "request",
                id: requestId,
                op: "containerCreate",
                body: { type: "directory", parentId: rootId, title }
            });
            // In the same breath, which is the only way to be inside the round trip the write costs.
            client.send({ channel: "system", type: "cancel", id: requestId });

            await new Promise((resolve) => setTimeout(resolve, 800));
            expect(client.answered(requestId)).toBeUndefined();

            /*
             * **And the directory exists.** That is the honest shape of cancelling a write and the
             * reason the protocol calls it cooperative: what is dropped is the answer, not the work.
             * A test that asserted the row was gone would be asserting a rollback nothing implements.
             */
            const listed = await app.server.inject({
                method: "GET",
                url: `/api/containers/${rootId}/children?limit=500`,
                headers: { authorization: `Bearer ${owner.token}` }
            });
            const titles = (listed.json().items as { title: string }[]).map((item) => item.title);
            expect(titles).toContain(title);
        } finally {
            client.close();
        }
    });

    it("carries the catalogued operations and nothing else", async () => {
        const client = await connect(owner.token);
        try {
            for (const frame of [
                // A route that exists and stays HTTP's: a plugin service's secrets.
                { channel: "system", type: "request", id: id(), op: "containerSecrets", params: { id: rootId } },
                // A name that is not a route at all.
                { channel: "system", type: "request", id: id(), op: "containerRestore", params: { id: rootId } },
                // And the shape the first version of this channel took, which is now nothing at all.
                { channel: "system", type: "request", id: id(), method: "POST", path: "/api/containers", body: {} }
            ]) {
                client.send(frame);
            }
            await new Promise((resolve) => setTimeout(resolve, 400));

            /*
             * Refused by the envelope, before the server has a handler to look for: `op` is an enum in
             * `@note/protocol`, so an operation nobody added is not a missing case in a switch, it is a
             * frame that does not parse.
             */
            const refusals = client.frames.filter((frame) => frame.type === "error" && frame.code === "bad_frame");
            expect(refusals).toHaveLength(3);
            expect(client.frames.some((frame) => frame.type === "response")).toBe(false);
        } finally {
            client.close();
        }
    });
});

/** The JSON of an answer, whether it came whole or in pieces. */
function jsonOf(client: Client, answer: Frame): unknown {
    if (answer.body !== undefined) {
        return answer.body;
    }
    const pieces = client.frames
        .filter((frame) => frame.type === "responsePart" && frame.replyTo === answer.replyTo)
        .map((frame) => frame.text ?? "");
    return JSON.parse(pieces.join("") + (answer.text ?? ""));
}

describe("reads over the socket", () => {
    it("answers what the route answers, with the route's entity tag", async () => {
        const made = await containers.create(owner.id, { type: "directory", parentId: rootId, title: "Read me" });
        const client = await connect(owner.token);
        try {
            const answer = await client.ask({
                channel: "system",
                type: "request",
                id: id(),
                op: "containerChildren",
                params: { id: rootId },
                query: { limit: "500" }
            });
            const overHttp = await app.server.inject({
                method: "GET",
                url: `/api/containers/${rootId}/children?limit=500`,
                headers: { authorization: `Bearer ${owner.token}`, "user-agent": "Mozilla/5.0 (X11; Linux x86_64)" }
            });
            expect(answer.status).toBe(200);
            // The same JSON byte for byte — both encode through the route's response schema.
            expect(JSON.stringify(jsonOf(client, answer))).toBe(overHttp.body);
            expect((jsonOf(client, answer) as { items: { id: string }[] }).items.map((item) => item.id)).toContain(
                made.id
            );
            expect(answer.etag).toBe(overHttp.headers.etag);
        } finally {
            client.close();
        }
    });

    it("answers 304 and no body when the caller's tag still names the answer", async () => {
        const client = await connect(owner.token);
        try {
            const ask = (ifNoneMatch?: string) =>
                client.ask({
                    channel: "system",
                    type: "request",
                    id: id(),
                    op: "container",
                    params: { id: rootId },
                    ...(ifNoneMatch && { ifNoneMatch })
                });
            const first = await ask();
            expect(first.status).toBe(200);
            expect(first.etag).toMatch(/^W\//);

            const again = await ask(first.etag);
            expect(again.status).toBe(304);
            expect(again.body).toBeUndefined();
            expect(again.etag).toBe(first.etag);

            expect((await ask('W/"something-else"')).status).toBe(200);
        } finally {
            client.close();
        }
    });

    it("sends a large answer in pieces that join to the route's JSON", async () => {
        const folder = await containers.create(owner.id, { type: "directory", parentId: rootId, title: "Many" });
        // About 200 KiB of listing: three pieces and a final frame, from few enough rows to make quickly.
        const padding = "x".repeat(990);
        for (let at = 0; at < 200; at += 1) {
            await containers.create(owner.id, { type: "directory", parentId: folder.id, title: `${at} ${padding}` });
        }
        const client = await connect(owner.token);
        try {
            const answer = await client.ask({
                channel: "system",
                type: "request",
                id: id(),
                op: "containerChildren",
                params: { id: folder.id },
                query: { limit: "500" }
            });
            const parts = client.frames.filter(
                (frame) => frame.type === "responsePart" && frame.replyTo === answer.replyTo
            );
            expect(parts.length).toBeGreaterThan(0);
            expect(answer.body).toBeUndefined();

            const overHttp = await app.server.inject({
                method: "GET",
                url: `/api/containers/${folder.id}/children?limit=500`,
                headers: { authorization: `Bearer ${owner.token}` }
            });
            expect(JSON.stringify(jsonOf(client, answer))).toBe(overHttp.body);
        } finally {
            client.close();
        }
    }, 120_000);

    it("hides from a stranger exactly what the route hides", async () => {
        const client = await connect(stranger.token);
        try {
            const answer = await client.ask({
                channel: "system",
                type: "request",
                id: id(),
                op: "container",
                params: { id: rootId }
            });
            const overHttp = await app.server.inject({
                method: "GET",
                url: `/api/containers/${rootId}`,
                headers: { authorization: `Bearer ${stranger.token}` }
            });
            expect(answer.type).toBe("response");
            expect(answer.status).toBe(overHttp.statusCode);
            expect(answer.status).toBeGreaterThanOrEqual(400);
        } finally {
            client.close();
        }
    });

    it("answers a read sent in the same breath as the hello", async () => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}/api/ws`);
        const frames: Frame[] = [];
        socket.addEventListener("message", (event: MessageEvent) => {
            if (typeof event.data === "string") {
                frames.push(JSON.parse(event.data) as Frame);
            }
        });
        try {
            await new Promise<void>((resolve) => socket.addEventListener("open", () => resolve()));
            const requestId = id();
            socket.send(
                JSON.stringify({
                    channel: "system",
                    type: "hello",
                    accessToken: owner.token,
                    clientId: "test-pipelined"
                })
            );
            socket.send(JSON.stringify({ channel: "system", type: "request", id: requestId, op: "containerRoots" }));
            const deadline = Date.now() + 5000;
            while (!frames.some((frame) => frame.replyTo === requestId)) {
                if (Date.now() > deadline) {
                    throw new Error("the pipelined read was never answered");
                }
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
            expect(frames.find((frame) => frame.replyTo === requestId)?.status).toBe(200);
            expect(frames.findIndex((frame) => frame.type === "welcome")).toBeLessThan(
                frames.findIndex((frame) => frame.replyTo === requestId)
            );
        } finally {
            socket.close();
        }
    });
});

describe("the desktop copy's walk over the socket", () => {
    it("answers each batched read exactly as its route does", async () => {
        const folder = await containers.create(owner.id, { type: "directory", parentId: rootId, title: "Walked" });
        const child = await containers.create(owner.id, { type: "directory", parentId: folder.id, title: "Below" });
        const ids = [rootId, folder.id, child.id].join(",");
        const client = await connect(owner.token);
        try {
            for (const [op, query, url] of [
                [
                    "containerChildrenBatch",
                    { parents: ids, limit: "200" },
                    `/api/containers/children?parents=${ids}&limit=200`
                ],
                ["containerFirstCopy", { limit: "50" }, "/api/containers/all?limit=50"],
                ["containerChanges", { since: "0", limit: "5" }, "/api/containers/changes?since=0&limit=5"],
                ["containerTexts", { ids }, `/api/containers/texts?ids=${ids}`],
                ["containerBlobsBatch", { ids }, `/api/containers/blobs?ids=${ids}`],
                ["containerCrdtBatch", { ids, kind: "tree" }, `/api/containers/crdt?ids=${ids}&kind=tree`]
            ] as const) {
                const answer = await client.ask({ channel: "system", type: "request", id: id(), op, query });
                const overHttp = await app.server.inject({
                    method: "GET",
                    url,
                    headers: { authorization: `Bearer ${owner.token}`, "user-agent": "Mozilla/5.0 (X11; Linux x86_64)" }
                });
                expect([op, answer.status]).toEqual([op, overHttp.statusCode]);
                expect([op, JSON.stringify(jsonOf(client, answer))]).toEqual([op, overHttp.body]);
                expect([op, answer.etag]).toEqual([op, overHttp.headers.etag]);
            }
        } finally {
            client.close();
        }
    });

    /** What HTTP says in `x-ratelimit-*`, which the walk paces itself by. */
    it("says what is left of the account's budget on every answer", async () => {
        const client = await connect(owner.token);
        try {
            const ask = () =>
                client.ask({ channel: "system", type: "request", id: id(), op: "container", params: { id: rootId } });
            const first = await ask();
            const second = await ask();
            expect(first.rate?.limit).toBe(config.API_READ_RATE_LIMIT);
            expect(second.rate!.remaining).toBe(first.rate!.remaining - 1);
            expect(second.rate!.resetSeconds).toBeGreaterThan(0);
            expect(second.rate!.resetSeconds).toBeLessThanOrEqual(60);
        } finally {
            client.close();
        }
    });

    /**
     * **One window for the socket, however many answers are open.** The walk asks a dozen batched
     * reads at once; each used to have a window of its own, so together they could put megabytes
     * ahead of a keystroke. Here the client reads but does not acknowledge — `autoPong: false` — and
     * the server must stop at one window's worth of the three answers until it does.
     */
    it("keeps one window of answer text in flight for the whole socket", async () => {
        const folder = await containers.create(owner.id, { type: "directory", parentId: rootId, title: "Window" });
        // About 120 KiB of listing: two pieces each, three answers, more than one window together.
        const padding = "w".repeat(990);
        for (let at = 0; at < 120; at += 1) {
            await containers.create(owner.id, { type: "directory", parentId: folder.id, title: `${at} ${padding}` });
        }

        const socket = new Ws(`ws://127.0.0.1:${port}/api/ws`, { autoPong: false });
        const frames: Frame[] = [];
        const pings: Buffer[] = [];
        socket.on("ping", (data: Buffer) => pings.push(data));
        socket.on("message", (data: Buffer) => frames.push(JSON.parse(data.toString("utf8")) as Frame));
        await new Promise<void>((resolve) => socket.on("open", () => resolve()));
        socket.send(
            JSON.stringify({ channel: "system", type: "hello", accessToken: owner.token, clientId: "window-test" })
        );
        const until = async (condition: () => boolean, ms: number) => {
            for (const deadline = Date.now() + ms; !condition() && Date.now() < deadline;) {
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
        };
        await until(() => frames.some((frame) => frame.type === "welcome"), 5000);

        try {
            const asked = [id(), id(), id()];
            for (const call of asked) {
                socket.send(
                    JSON.stringify({
                        channel: "system",
                        type: "request",
                        id: call,
                        op: "containerChildren",
                        params: { id: folder.id },
                        query: { limit: "500" }
                    })
                );
            }
            const textSent = () =>
                frames
                    .filter((frame) => frame.replyTo && asked.includes(frame.replyTo))
                    .reduce((total, frame) => total + (frame.text?.length ?? 0), 0);
            const settled = () =>
                frames.filter((frame) => frame.type === "response" && asked.includes(frame.replyTo ?? "")).length;

            await until(() => textSent() > 0, 10_000);
            // Long enough for everything to arrive if nothing were holding it back.
            await new Promise((resolve) => setTimeout(resolve, 1500));
            expect(textSent()).toBeLessThanOrEqual(256 * 1024);
            expect(settled()).toBeLessThan(3);

            // Acknowledged — every ping so far, and every one after — and the rest arrives.
            const pong = setInterval(() => {
                for (const data of pings.splice(0)) {
                    socket.pong(data);
                }
            }, 20);
            try {
                await until(() => settled() === 3, 20_000);
            } finally {
                clearInterval(pong);
            }
            expect(settled()).toBe(3);
            expect(textSent()).toBeGreaterThan(256 * 1024);
        } finally {
            socket.close();
        }
    }, 120_000);
});

describe("a render token over the socket", () => {
    /**
     * The export page reads its container over the socket like every other page, so the HTTP rule
     * (`auth/plugin.ts`) holds here too: reads only, and only of the scoped container.
     */
    it("reads its own container, and nothing else, and writes nothing", async () => {
        const other = await containers.create(owner.id, { type: "directory", parentId: rootId, title: "Not scoped" });
        const scoped = await containers.create(owner.id, { type: "directory", parentId: rootId, title: "Scoped" });
        const token = await signRenderToken(config, {
            userId: owner.id,
            role: "member",
            familyId: uuidv7(),
            containerId: scoped.id
        });
        const client = await connect(token);
        try {
            const ask = (op: string, extra: Record<string, unknown>) =>
                client.ask({ channel: "system", type: "request", id: id(), op, ...extra });

            expect((await ask("container", { params: { id: scoped.id } })).status).toBe(200);

            for (const refused of [
                await ask("container", { params: { id: other.id } }),
                await ask("containerBatch", { query: { ids: `${scoped.id},${other.id}` } }),
                await ask("containerRoots", {}),
                await ask("containerUpdate", { params: { id: scoped.id }, body: { title: "Renamed" } }),
                // Named only by a query value — a cursor or a batch — is not named (review 2026-12-14,
                // M6): the first copy after the render's own id was a page of the whole account.
                await ask("containerFirstCopy", { query: { after: scoped.id, limit: "1000" } }),
                await ask("containerBatch", { query: { ids: scoped.id } }),
                // Named in params, and another id in the query: refused, as HTTP's `?target=`.
                await ask("containerCanEmbed", { params: { id: scoped.id }, query: { target: other.id } })
            ]) {
                expect(refused.type).toBe("error");
                expect(refused.code).toBe("forbidden");
            }
            expect((await containers.get(owner.id, scoped.id)).title).toBe("Scoped");
        } finally {
            client.close();
        }
    });
});

describe("how many sockets one account may hold", () => {
    /**
     * Every budget on the socket is per connection, and the upgrade is a GET with no bearer, so
     * without a cap one token multiplied every budget by however many sockets it opened. The
     * thirty-third is refused at hello with its own close code; the account's other sockets are
     * untouched, and closing one makes room for another.
     */
    it("refuses the socket past the cap, and only that one", async () => {
        const held: Client[] = [];
        try {
            for (let at = 0; at < 32; at += 1) {
                held.push(await connect(stranger.token));
            }
            const refused = new WebSocket(`ws://127.0.0.1:${port}/api/ws`);
            const closed = await new Promise<{ code: number; welcomed: boolean }>((resolve, reject) => {
                let welcomed = false;
                refused.addEventListener("open", () => {
                    refused.send(
                        JSON.stringify({
                            channel: "system",
                            type: "hello",
                            accessToken: stranger.token,
                            clientId: "test-one-too-many"
                        })
                    );
                });
                refused.addEventListener("message", (event: MessageEvent) => {
                    if (typeof event.data === "string" && (JSON.parse(event.data) as Frame).type === "welcome") {
                        welcomed = true;
                    }
                });
                refused.addEventListener("close", (event: CloseEvent) => resolve({ code: event.code, welcomed }));
                setTimeout(() => reject(new Error("the refusal never came")), 5000);
            });
            expect(closed).toEqual({ code: 4004, welcomed: false });

            // The ones already open still work.
            const first = held[0]!;
            first.send({ channel: "system", type: "ping" });
            const deadline = Date.now() + 5000;
            while (!first.frames.some((frame) => frame.type === "pong")) {
                if (Date.now() > deadline) {
                    throw new Error("an open socket stopped answering");
                }
                await new Promise((resolve) => setTimeout(resolve, 10));
            }

            // And a closed one makes room.
            held.pop()!.close();
            await new Promise((resolve) => setTimeout(resolve, 100));
            held.push(await connect(stranger.token));
        } finally {
            for (const client of held) {
                client.close();
            }
        }
    });
});

/** A socket that has said nothing yet, with what it was sent and how it closed. */
async function bareSocket(): Promise<{ socket: WebSocket; frames: Frame[]; closed: Promise<number> }> {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/ws`);
    const frames: Frame[] = [];
    socket.addEventListener("message", (event: MessageEvent) => {
        if (typeof event.data === "string") {
            frames.push(JSON.parse(event.data) as Frame);
        }
    });
    const closed = new Promise<number>((resolve) => socket.addEventListener("close", (event) => resolve(event.code)));
    await new Promise<void>((resolve) => socket.addEventListener("open", () => resolve()));
    return { socket, frames, closed };
}

/** Resolves with the close code, or rejects when the socket is still open after `ms`. */
function closedWithin(closed: Promise<number>, ms: number): Promise<number> {
    return Promise.race([
        closed,
        new Promise<number>((_, reject) => setTimeout(() => reject(new Error("the socket stayed open")), ms))
    ]);
}

/** 8 KiB deflated was 8 MiB to parse (review 2026-12-14, H1): many tiny objects, each a parse step. */
const parseHeavy = (bytes: number) => `[${"{},".repeat(Math.floor(bytes / 3) - 1)}{}]`;

describe("what a text frame may cost", () => {
    /**
     * Measured before it is parsed: a few KiB until a hello is accepted, HTTP's megabyte after. Before
     * the hello any frame the server cannot use closes the socket; signed in, it is refused, and a
     * socket that keeps sending them is closed.
     */
    it("closes a socket whose first frame is over the pre-hello cap, unparsed", async () => {
        const { socket, closed } = await bareSocket();
        socket.send(parseHeavy(64 * 1024));
        expect(await closedWithin(closed, 5000)).toBe(1009);
    });

    it("closes a socket whose first frame is not a message, rather than answering and waiting", async () => {
        const { socket, frames, closed } = await bareSocket();
        socket.send(JSON.stringify({ channel: "system", type: "nonsense" }));
        expect(await closedWithin(closed, 5000)).toBe(4001);
        expect(frames.some((frame) => frame.code === "bad_frame")).toBe(false);
    });

    it("refuses a request over a megabyte by its id, and keeps the socket", async () => {
        const client = await connect(owner.token);
        try {
            const requestId = id();
            const answer = await client.ask({
                channel: "system",
                type: "request",
                id: requestId,
                op: "containerCreate",
                body: { type: "directory", parentId: rootId, title: "Too large", padding: parseHeavy(1100 * 1024) }
            });
            expect(answer).toMatchObject({ type: "error", code: "too_large", replyTo: requestId });

            const after = await client.ask({ channel: "system", type: "request", id: id(), op: "containerRoots" });
            expect(after.type).toBe("response");
        } finally {
            client.close();
        }
    });

    it("closes a signed-in socket after a handful of frames it cannot use", async () => {
        const client = await connect(owner.token);
        try {
            for (let at = 0; at < 9; at += 1) {
                client.send({ channel: "system", type: "nonsense" });
            }
            const deadline = Date.now() + 5000;
            while (!client.frames.some((frame) => frame.type === "error" && frame.code === "1008")) {
                if (Date.now() > deadline) {
                    throw new Error("the socket was not closed");
                }
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
            expect(client.frames.filter((frame) => frame.code === "bad_frame")).toHaveLength(9);
        } finally {
            client.close();
        }
    });

    it("drops a presence state over its size without counting it against the socket", async () => {
        const client = await connect(owner.token);
        try {
            const state = { drawing: "x".repeat(70 * 1024) };
            for (let at = 0; at < 12; at += 1) {
                client.send({ channel: "presence", type: "awareness", containerId: rootId, state });
            }
            const after = await client.ask({ channel: "system", type: "request", id: id(), op: "containerRoots" });
            expect(after.type).toBe("response");
            expect(client.frames.some((frame) => frame.type === "error")).toBe(false);
        } finally {
            client.close();
        }
    });
});
