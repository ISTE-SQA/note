import { sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import { loadConfig, type Config } from "../src/config.js";
import type { ContainerService } from "../src/containers/service.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { identities, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";

/**
 * Writes over the socket (ADR 0138).
 *
 * Two claims. That a write sent as a frame is the *same* write — same schema, same ACL, same status
 * as the HTTP route it stands for, because it shares all three rather than restating them. And the
 * invariant the client's fallback depends on: **an `error` frame means nothing ran, a `response`
 * means it did**, refusal included. A server that broke that rule would have clients making some
 * writes twice, and nothing else in the system would notice.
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

    const answered = (id: string) => frames.find((frame) => frame.replyTo === id);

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
                containerId: made.id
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

    it("carries the four operations and nothing else", async () => {
        const client = await connect(owner.token);
        try {
            for (const frame of [
                // A read. Reads are local since ADR 0135; the ones left are large and belong on HTTP.
                { channel: "system", type: "request", id: id(), op: "containerChildren" },
                // An ordinary write that is simply not on the allowlist.
                { channel: "system", type: "request", id: id(), op: "containerRestore", containerId: rootId },
                // And the shape the first version of this channel took, which is now nothing at all.
                { channel: "system", type: "request", id: id(), method: "POST", path: "/api/containers", body: {} }
            ]) {
                client.send(frame);
            }
            await new Promise((resolve) => setTimeout(resolve, 400));

            /*
             * Refused by the envelope, before the server has a handler to look for: `op` is an enum
             * of four in `@note/protocol`, so an operation nobody added is not a missing case in a
             * switch, it is a frame that does not parse.
             */
            const refusals = client.frames.filter((frame) => frame.type === "error" && frame.code === "bad_frame");
            expect(refusals).toHaveLength(3);
            expect(client.frames.some((frame) => frame.type === "response")).toBe(false);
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
