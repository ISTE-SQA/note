import type { Container, SyncContainers } from "@note/protocol";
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
 * Containers, pushed over the socket (ADR 0137).
 *
 * The claim being tested is that a client asks **once** and is then kept level without asking again:
 * one `containersSince` per connection, batches of whole rows back, and every later change arriving
 * as the same frame. So the assertions are about what turns up unasked-for, and about the two things
 * that are easy to get wrong when a server pushes rows — that the set is the reader's own, and that
 * `permission` is the reader's rather than the container's.
 */

const prefix = `push-${Date.now()}`;
const password = "test-password-not-secret";

let config: Config;
let app: App;
let db: Database;
let close: () => Promise<void>;
let containers: ContainerService;
let port = 0;

const owner = { id: uuidv7(), email: `${prefix}-owner@example.test`, token: "" };
const other = { id: uuidv7(), email: `${prefix}-other@example.test`, token: "" };
let rootId = "";

beforeAll(async () => {
    config = loadConfig({
        ...process.env,
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        AUTH_SECRET: "test-secret-that-is-long-enough-for-the-checks",
        // The push reads the same clock the feed does, and these create a row and read it back in the
        // same tick; the settle window is for transactions that straddle each other.
        CHANGE_SETTLE_SECONDS: "0",
        DATABASE_URL: process.env.DATABASE_URL ?? "postgres://note:note@127.0.0.1:5432/note"
    } as NodeJS.ProcessEnv);

    const owned = createDatabase(config);
    db = owned.db;
    close = owned.close;
    app = await buildApp(config, { db });
    containers = app.server.containerService;

    for (const user of [owner, other]) {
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

    // A real listener, because `inject` cannot upgrade a connection.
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

interface Client {
    batches: SyncContainers[];
    rows: () => Container[];
    send: (frame: unknown) => void;
    waitFor: (predicate: (batches: SyncContainers[]) => boolean, label: string) => Promise<void>;
    close: () => void;
}

/** Opens a socket, completes the handshake, and collects every `containers` frame it is sent. */
async function connect(token: string): Promise<Client> {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/ws`);
    const batches: SyncContainers[] = [];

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
            const frame = JSON.parse(event.data) as { type?: string };
            if (frame.type === "welcome") {
                resolve();
            }
            if (frame.type === "containers") {
                batches.push(frame as SyncContainers);
            }
        });
        setTimeout(() => reject(new Error("handshake timed out")), 5000);
    });

    return {
        batches,
        rows: () => batches.flatMap((batch) => batch.rows),
        send: (frame) => socket.send(JSON.stringify(frame)),
        waitFor: async (predicate, label) => {
            const deadline = Date.now() + 10_000;
            while (!predicate(batches)) {
                if (Date.now() > deadline) {
                    throw new Error(`timed out waiting for ${label}`);
                }
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
        },
        close: () => socket.close()
    };
}

/** Asks for everything and waits until the server says this client is level. */
async function copied(client: Client): Promise<void> {
    client.send({ channel: "sync", type: "containersSince", since: 0 });
    await client.waitFor((batches) => batches.some((batch) => batch.complete), "the copy to complete");
}

describe("containers pushed over the socket", () => {
    it("waits for the peer to acknowledge each frame before sending the next", async () => {
        /*
         * **The bound on what a copy can put in front of a keystroke** (ADR 0137), and the reason it
         * is a ping rather than a number: this shipped watching `bufferedAmount`, and measured on a
         * 100 KB/s link that value never left zero while a ping on the same socket took 35 seconds to
         * come back. The kernel's send buffer holds the megabytes and no API here can see it.
         *
         * So the assertion is that the server *asks*: a ping per frame, answered by the peer's own
         * runtime, which is proof the frame has been read. `ws` rather than the global `WebSocket`,
         * because only a real client library reports the pings it answered.
         */
        const { WebSocket: NodeSocket } = await import("ws");
        const socket = new NodeSocket(`ws://127.0.0.1:${port}/api/ws`);
        let pings = 0;
        let batches = 0;
        let complete = false;
        socket.on("ping", () => {
            pings += 1;
        });

        try {
            await new Promise<void>((resolve, reject) => {
                socket.on("error", reject);
                socket.on("open", () =>
                    socket.send(
                        JSON.stringify({
                            channel: "system",
                            type: "hello",
                            accessToken: owner.token,
                            clientId: `ack-${Math.random().toString(36).slice(2, 10)}`
                        })
                    )
                );
                socket.on("message", (raw: Buffer) => {
                    const frame = JSON.parse(raw.toString()) as { type?: string; complete?: boolean };
                    if (frame.type === "welcome") {
                        resolve();
                    }
                    if (frame.type === "containers") {
                        batches += 1;
                        if (frame.complete) {
                            complete = true;
                        }
                    }
                });
                setTimeout(() => reject(new Error("handshake timed out")), 5000);
            });

            socket.send(JSON.stringify({ channel: "sync", type: "containersSince", since: 0 }));
            const deadline = Date.now() + 20_000;
            while (!complete && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 20));
            }

            expect(complete).toBe(true);
            expect(batches).toBeGreaterThan(0);
            // One per frame. Not an exact equality: the gateway's own heartbeat pings this socket too,
            // and both mechanisms read the same pongs on purpose.
            expect(pings).toBeGreaterThanOrEqual(batches);
        } finally {
            socket.close();
        }
    });

    it("sends everything this account can read, and says when it is level", async () => {
        const made = await containers.create(owner.id, {
            type: "directory",
            parentId: rootId,
            title: "pushed to me",
            icon: null,
            config: null
        });

        const client = await connect(owner.token);
        try {
            await copied(client);
            const ids = client.rows().map((row) => row.id);
            expect(ids).toContain(made.id);
            expect(ids).toContain(rootId);
            // Whole DTOs, not ids: the entire reason a client no longer has to ask for anything.
            expect(client.rows().find((row) => row.id === made.id)).toMatchObject({
                title: "pushed to me",
                type: "directory",
                permission: "admin"
            });
            // And a watermark to come back with, which is what makes the next connection cheap.
            expect(client.batches.at(-1)!.watermark).toBeGreaterThan(0);
        } finally {
            client.close();
        }
    });

    it("does not send a stranger's containers", async () => {
        const mine = await containers.create(owner.id, {
            type: "directory",
            parentId: rootId,
            title: "not for them",
            icon: null,
            config: null
        });

        const stranger = await connect(other.token);
        try {
            await copied(stranger);
            expect(stranger.rows().map((row) => row.id)).not.toContain(mine.id);
        } finally {
            stranger.close();
        }
    });

    it("pushes a change to an open socket with nothing asked for", async () => {
        const client = await connect(owner.token);
        try {
            await copied(client);
            const before = client.rows().length;

            // Nothing is sent from the client here. That is the assertion.
            const late = await containers.create(owner.id, {
                type: "directory",
                parentId: rootId,
                title: "arrived by itself",
                icon: null,
                config: null
            });

            await client.waitFor(
                (batches) => batches.flatMap((batch) => batch.rows).some((row) => row.id === late.id),
                "the new container to arrive unasked"
            );
            expect(client.rows().length).toBeGreaterThan(before);
            expect(client.rows().find((row) => row.id === late.id)?.title).toBe("arrived by itself");
        } finally {
            client.close();
        }
    });

    it("pushes a change that another instance made, not only its nudge", async () => {
        /*
         * The bus never delivers to its own publisher, so an instance's local sockets are fed by
         * `containerService.onChange` and every other instance's by `SyncHub.onContainerChanged`.
         * This is that second half, driven at the seam the bus branch calls: without the wiring in
         * `app.ts` the hook is undefined and no row is sent, which is exactly what a second replica
         * would have looked like.
         */
        const client = await connect(owner.token);
        try {
            await copied(client);

            const elsewhere = await containers.create(owner.id, {
                type: "directory",
                parentId: rootId,
                title: "made on another instance",
                icon: null,
                config: null
            });
            await client.waitFor(
                (batches) => batches.flatMap((batch) => batch.rows).some((row) => row.id === elsewhere.id),
                "the local push"
            );

            // Renamed straight in the database, so the local `onChange` listener never fires and the
            // only thing that can deliver the new title is the cross-instance hook.
            await db.execute(
                sql`update container set title = 'renamed on another instance' where id = ${elsewhere.id}::uuid`
            );
            expect(app.server.syncHub.onContainerChanged).toBeTypeOf("function");
            app.server.syncHub.onContainerChanged?.({
                containerId: elsewhere.id,
                parentId: rootId,
                change: "updated"
            });

            await client.waitFor(
                (batches) =>
                    batches
                        .flatMap((batch) => batch.rows)
                        .some((row) => row.id === elsewhere.id && row.title === "renamed on another instance"),
                "the row a second instance's change produces"
            );
        } finally {
            client.close();
        }
    });

    it("gives each reader their own permission for the same container", async () => {
        const shared = await containers.create(owner.id, {
            type: "directory",
            parentId: rootId,
            title: "shared at view",
            icon: null,
            config: null
        });
        await app.server.sharing.share(owner.id, shared.id, [{ subjectId: other.id, level: "view" }]);

        const mine = await connect(owner.token);
        const theirs = await connect(other.token);
        try {
            await copied(mine);
            await copied(theirs);
            // The one thing a container push cannot encode once for everybody: `permission` belongs
            // to the reader, so the same container is two different rows on two sockets.
            expect(mine.rows().find((row) => row.id === shared.id)?.permission).toBe("admin");
            expect(theirs.rows().find((row) => row.id === shared.id)?.permission).toBe("view");
        } finally {
            mine.close();
            theirs.close();
        }
    });

    it("continues from a watermark rather than sending everything again", async () => {
        const early = await containers.create(owner.id, {
            type: "directory",
            parentId: rootId,
            title: "already copied",
            icon: null,
            config: null
        });

        const first = await connect(owner.token);
        let watermark: number;
        try {
            await copied(first);
            expect(first.rows().map((row) => row.id)).toContain(early.id);
            watermark = first.batches.at(-1)!.watermark;
        } finally {
            first.close();
        }

        const late = await containers.create(owner.id, {
            type: "directory",
            parentId: rootId,
            title: "made between connections",
            icon: null,
            config: null
        });

        const second = await connect(owner.token);
        try {
            second.send({ channel: "sync", type: "containersSince", since: watermark });
            await second.waitFor(
                (batches) => batches.flatMap((batch) => batch.rows).some((row) => row.id === late.id),
                "the container made between connections"
            );
            /*
             * The point of the watermark: what comes back is the difference, not the workspace.
             *
             * Asserted about a container that has not been touched since — **not** about the root,
             * which is the mistake the first version of this made: creating a child bumps its
             * parent, so the root legitimately appears on any catch-up that covers a creation
             * beneath it. A row that turns up for a good reason is not evidence of a full resend.
             */
            expect(second.rows().map((row) => row.id)).not.toContain(early.id);
        } finally {
            second.close();
        }
    });
});
