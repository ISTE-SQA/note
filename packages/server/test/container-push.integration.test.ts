import { decodeBinaryFrame, type Container, type SyncBlobs, type UploadTicket } from "@note/protocol";
import type { SyncContainers } from "@note/protocol";
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import { signRenderToken } from "../src/auth/tokens.js";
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
        DATABASE_URL: process.env.DATABASE_URL ?? "postgres://note:note@127.0.0.1:5432/note",
        // The file push needs somewhere to read bytes from, and the run does not load `.env`.
        S3_ACCESS_KEY_ID: process.env.S3_ACCESS_KEY_ID ?? "noteaccess",
        S3_SECRET_ACCESS_KEY: process.env.S3_SECRET_ACCESS_KEY ?? "notesecret"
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
    /** Blob listings the server sent unasked, and the refusals it sent when asked (ADR 0140). */
    listings: SyncBlobs["items"];
    refused: { channel: string; type: string; blobId: string; containerId: string }[];
    /** `system` errors — how a frame this session may not send is answered (ADR 0006). */
    errors: { code: string; message: string; replyTo?: string }[];
    /** Answers to a socket write (ADR 0138), so a refusal can be told from a write that ran. */
    answers: { replyTo: string; status: number }[];
    /** Containers this socket was told it is subscribed to. */
    subscribed: string[];
    /**
     * Every `containers` row and every `containerChanged` nudge, in the order the socket read them
     * (ADR 0148). One list rather than two, because the claim is about their **interleaving**.
     */
    arrivals: { kind: "row" | "nudge"; containerId: string }[];
    /** Binary `blob` frames, decoded, in the order they arrived. */
    pieces: { header: { blobId: string; containerId: string; contentType: string; last: boolean }; bytes: Buffer }[];
    rows: () => Container[];
    send: (frame: unknown) => void;
    waitFor: (predicate: (batches: SyncContainers[]) => boolean, label: string) => Promise<void>;
    until: (predicate: () => boolean, label: string) => Promise<void>;
    close: () => void;
}

/** Opens a socket, completes the handshake, and collects every `containers` frame it is sent. */
async function connect(token: string): Promise<Client> {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/ws`);
    socket.binaryType = "arraybuffer";
    const batches: SyncContainers[] = [];
    const listings: SyncBlobs["items"] = [];
    const refused: Client["refused"] = [];
    const errors: Client["errors"] = [];
    const answers: Client["answers"] = [];
    const subscribed: string[] = [];
    const pieces: Client["pieces"] = [];
    const arrivals: Client["arrivals"] = [];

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
                // The bytes of a file (ADR 0140), in the same binary framing a CRDT update uses.
                const decoded = decodeBinaryFrame(new Uint8Array(event.data as ArrayBuffer));
                if (decoded?.header.type === "blob") {
                    pieces.push({ header: decoded.header, bytes: Buffer.from(decoded.payload) });
                }
                return;
            }
            const frame = JSON.parse(event.data) as { type?: string };
            if (frame.type === "welcome") {
                resolve();
            }
            if (frame.type === "containers") {
                batches.push(frame as SyncContainers);
                for (const row of (frame as SyncContainers).rows) {
                    arrivals.push({ kind: "row", containerId: row.id });
                }
            }
            if (frame.type === "containerChanged") {
                arrivals.push({
                    kind: "nudge",
                    containerId: (frame as unknown as { containerId: string }).containerId
                });
            }
            if (frame.type === "blobs") {
                listings.push(...(frame as SyncBlobs).items);
            }
            if (frame.type === "blobMissing") {
                refused.push(frame as unknown as Client["refused"][number]);
            }
            if (frame.type === "error") {
                errors.push(frame as unknown as Client["errors"][number]);
            }
            if (frame.type === "response") {
                answers.push(frame as unknown as Client["answers"][number]);
            }
            if (frame.type === "subscribed") {
                subscribed.push((frame as unknown as { containerId: string }).containerId);
            }
        });
        setTimeout(() => reject(new Error("handshake timed out")), 5000);
    });

    const until = async (predicate: () => boolean, label: string) => {
        const deadline = Date.now() + 10_000;
        while (!predicate()) {
            if (Date.now() > deadline) {
                throw new Error(`timed out waiting for ${label}`);
            }
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
    };

    return {
        batches,
        listings,
        refused,
        errors,
        answers,
        subscribed,
        pieces,
        arrivals,
        rows: () => batches.flatMap((batch) => batch.rows),
        send: (frame) => socket.send(JSON.stringify(frame)),
        waitFor: async (predicate, label) => until(() => predicate(batches), label),
        until,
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

    it("gives an account with no root yet one, in the copy it asked for", async () => {
        // How `seed:admin` and an accepted invitation leave an account: a user and an identity, and
        // no container. The shell's first question is this copy, and nothing else makes the root.
        const fresh = { id: uuidv7(), email: `${prefix}-fresh@example.test` };
        await db.insert(users).values({
            id: fresh.id,
            email: fresh.email,
            displayName: fresh.email,
            role: "admin",
            passwordHash: await hashPassword(password)
        });
        await db.insert(identities).values({ id: uuidv7(), userId: fresh.id, provider: "local", subject: fresh.id });
        const login = await app.server.inject({
            method: "POST",
            url: "/api/auth/login",
            payload: { email: fresh.email, password }
        });

        const client = await connect(login.json().accessToken as string);
        try {
            await copied(client);
            // The sidebar draws nothing until a root owned by the reader has arrived. By id: the top of
            // the tree is sent ahead of the scan and again inside it (ADR 0169), and a receiver upserts.
            const held = [...new Map(client.rows().map((row) => [row.id, row])).values()];
            expect(held.filter((row) => row.parentId === null && row.ownerId === fresh.id)).toEqual([
                expect.objectContaining({ type: "directory", title: "Home", permission: "admin" })
            ]);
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
            // Somebody's change arriving, not a page of this reader's catch-up (L5): a receiver must
            // not take its watermark or its `complete` as where it stands.
            const announced = client.batches.find((batch) => batch.rows.some((row) => row.id === late.id))!;
            expect(announced.live).toBe(true);
            expect(client.batches.filter((batch) => batch.complete && !batch.live)).not.toHaveLength(0);
        } finally {
            client.close();
        }
    });

    it("tells a reader that a document's content changed, without it subscribing (ADR 0219)", async () => {
        /*
         * The live half of the feed's `documents`. A service writing a mail body or a chat message
         * reached only the sockets subscribed to that document, so a view drawing the *text* of
         * containers it had not opened had no event to re-read on — and asked the server twice for
         * everything, or polled. The settle is what announces it: once per burst, 400 ms after the
         * last update.
         */
        const reader = await connect(owner.token);
        const stranger = await connect(other.token);
        try {
            await copied(reader);
            await copied(stranger);
            const page = await containers.create(owner.id, {
                type: "document",
                parentId: rootId,
                title: "written by somebody else",
                icon: null,
                config: null
            });
            await app.server.contentWriter.write(owner.id, page.id, "document", "Some new words.", "replace");

            await reader.waitFor(
                (batches) =>
                    batches.some((batch) =>
                        batch.documents.some((doc) => doc.containerId === page.id && doc.kind === "content")
                    ),
                "the document to be announced"
            );
            const announced = reader.batches.find((batch) =>
                batch.documents.some((doc) => doc.containerId === page.id)
            )!;
            expect(announced.live).toBe(true);
            // The row rides along, so a receiver knows where the container is.
            expect(announced.rows.map((row) => row.id)).toEqual([page.id]);

            // Given the same time, a reader who may not see it is told nothing, not even the id.
            await new Promise((resolve) => setTimeout(resolve, 300));
            expect(stranger.batches.some((batch) => batch.documents.some((doc) => doc.containerId === page.id))).toBe(
                false
            );
        } finally {
            reader.close();
            stranger.close();
        }
    });

    it("sends the row before the nudge about it", async () => {
        /*
         * **The nudge must not overtake the row it is about** (ADR 0148).
         *
         * The nudge is the plugin API's published contract and says only that *something* changed, so
         * a plugin answers one by re-reading — and since ADR 0141 what it re-reads is the copy these
         * rows fill. Sent side by side, the two raced one ACL resolve against a row read and the
         * nudge won by two to four milliseconds every time, so every plugin that refreshed on a
         * change read the state that change had just replaced. It reached a user as a chat room whose
         * unread badge would not go away when they opened it: the count was zeroed, the rail was
         * nudged, it re-read, and the row with the zero in it arrived immediately afterwards with
         * nobody left to look at it. A reload was the only thing that cleared it.
         *
         * Ordering is enough because the two frames go down one socket and the shell applies a row
         * synchronously when it reads one.
         */
        const client = await connect(owner.token);
        try {
            await copied(client);

            const subject = await containers.create(owner.id, {
                type: "directory",
                parentId: rootId,
                title: "before",
                icon: null,
                config: null
            });
            await client.until(
                () => client.arrivals.some((seen) => seen.kind === "nudge" && seen.containerId === subject.id),
                "the creation to be announced"
            );
            client.arrivals.length = 0;

            await containers.update(owner.id, subject.id, { title: "after" });
            await client.until(
                () => client.arrivals.some((seen) => seen.kind === "nudge" && seen.containerId === subject.id),
                "the nudge for the change"
            );
            // A moment more, in case the row is the one that is late: the failure this guards against
            // is an ordering one, and a list that stops at the nudge could not show it.
            await new Promise((resolve) => setTimeout(resolve, 200));

            const mine = client.arrivals.filter((seen) => seen.containerId === subject.id);
            expect(mine.map((seen) => seen.kind)).toEqual(["row", "nudge"]);
            // And the row that arrived first is the one carrying the change, not a repeat of the old.
            const rows = client.rows().filter((row) => row.id === subject.id);
            expect(rows[rows.length - 1]?.title).toBe("after");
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

/**
 * A reader who loses a container without it being destroyed (M7, the 2026-09-17 review; ADR 0195).
 *
 * A delete has a tombstone, and `removed` carries it. A withdrawn share, or a document moved out of
 * the shared folder, destroys nothing: every row is still in the owner's tree, so no feed page and no
 * removal will ever mention it to the person who lost it. The push is the one moment the platform
 * knows, and these assert that it says so — to the socket that is already open, unasked.
 */
describe("a container taken out of what somebody reads", () => {
    it("is named as unreadable to a grantee whose share is withdrawn", async () => {
        const folder = await containers.create(owner.id, {
            type: "directory",
            parentId: rootId,
            title: "shared, then not",
            icon: null,
            config: null
        });
        await app.server.sharing.share(owner.id, folder.id, [{ subjectId: other.id, level: "view" }]);
        const theirs = await connect(other.token);
        try {
            await copied(theirs);
            expect(theirs.rows().some((row) => row.id === folder.id)).toBe(true);

            // Through the route, because the route is what raises `aclChanged`.
            const withdrawn = await app.server.inject({
                method: "PUT",
                url: `/api/containers/${folder.id}/acl`,
                headers: { authorization: `Bearer ${owner.token}` },
                payload: { grants: [] }
            });
            expect(withdrawn.statusCode).toBe(204);

            await theirs.waitFor(
                (batches) => batches.some((batch) => batch.unreadable?.includes(folder.id)),
                "the withdrawn folder to be named unreadable"
            );
            const frame = theirs.batches.find((batch) => batch.unreadable?.includes(folder.id))!;
            // Ids only: there is no row this reader may be sent.
            expect(frame.rows).toEqual([]);
            expect(frame.live).toBe(true);
        } finally {
            theirs.close();
        }
    });

    it("is named as unreadable to a grantee when it is moved out of the shared folder", async () => {
        const folder = await containers.create(owner.id, {
            type: "directory",
            parentId: rootId,
            title: "shared folder",
            icon: null,
            config: null
        });
        const page = await containers.create(owner.id, {
            type: "directory",
            parentId: folder.id,
            title: "moved out of it",
            icon: null,
            config: null
        });
        await app.server.sharing.share(owner.id, folder.id, [{ subjectId: other.id, level: "view" }]);
        const theirs = await connect(other.token);
        const mine = await connect(owner.token);
        try {
            await copied(theirs);
            await copied(mine);
            expect(theirs.rows().some((row) => row.id === page.id)).toBe(true);

            await containers.move(owner.id, page.id, { parentId: rootId });

            await theirs.waitFor(
                (batches) => batches.some((batch) => batch.unreadable?.includes(page.id)),
                "the moved page to be named unreadable"
            );
            // The owner can still read it, so the owner is sent the row and not the id.
            await mine.waitFor(
                (batches) => batches.some((batch) => batch.live && batch.rows.some((row) => row.id === page.id)),
                "the owner to be sent the moved row"
            );
            expect(mine.batches.some((batch) => batch.unreadable?.includes(page.id))).toBe(false);
        } finally {
            theirs.close();
            mine.close();
        }
    });

    it("says nothing to a reader who cannot read an ordinary change", async () => {
        // A rename in somebody else's tree is not a narrowing, and it names nothing to anyone.
        const theirs = await connect(other.token);
        const mine = await connect(owner.token);
        try {
            await copied(theirs);
            await copied(mine);
            const privately = await containers.create(owner.id, {
                type: "directory",
                parentId: rootId,
                title: "private",
                icon: null,
                config: null
            });
            await containers.update(owner.id, privately.id, { title: "private, renamed" });
            await mine.waitFor(
                (batches) => batches.some((batch) => batch.rows.some((row) => row.title === "private, renamed")),
                "the rename to reach the owner"
            );
            // The fan-out to the two readers is one loop; a moment is enough for the other half of it.
            await new Promise((resolve) => setTimeout(resolve, 200));
            expect(theirs.batches.some((batch) => batch.unreadable?.includes(privately.id))).toBe(false);
        } finally {
            theirs.close();
            mine.close();
        }
    });
});

/**
 * Files, pushed down the same socket (ADR 0140).
 *
 * The gap this closes was invisible for as long as both halves were slow. Rows moved onto the socket
 * with ADR 0137 and their **contents** stayed on the desktop's rate-limited HTTP walk, so a copy
 * filled in a minute and then spent hours fetching images — and for those hours it was a copy that
 * looked complete and could not draw a thing. Reported as "all containers were downloaded correctly,
 * but not the blob storage files needed for them to work".
 */
describe("the files those containers hold", () => {
    /** An upload, exactly as a browser makes one: ask for a ticket, then PUT the bytes. */
    async function upload(containerId: string, token: string, bytes: Buffer, contentType = "image/png") {
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        const asked = await app.server.inject({
            method: "POST",
            url: "/api/blobs",
            headers: { authorization: `Bearer ${token}` },
            payload: { containerId, sha256, size: bytes.byteLength, contentType, role: "content" }
        });
        expect(asked.statusCode).toBe(201);
        const ticket = asked.json() as UploadTicket;
        const stored = await app.server.inject({
            method: "PUT",
            url: `${ticket.upload.url}?containerId=${containerId}`,
            headers: { authorization: `Bearer ${token}`, ...ticket.upload.headers },
            payload: bytes
        });
        expect(stored.statusCode).toBe(200);
        return ticket.blob.id;
    }

    it("tells a copy what a container holds, and sends the bytes when asked", async () => {
        const folder = await containers.create(owner.id, {
            type: "directory",
            parentId: rootId,
            title: "with a picture",
            icon: null,
            config: null
        });
        const bytes = Buffer.from(`the bytes of ${prefix}`);
        const blobId = await upload(folder.id, owner.token, bytes);

        const client = await connect(owner.token);
        // The one frame that asks for everything — and, this time, for the files as well.
        client.send({ channel: "sync", type: "containersSince", since: 0, blobs: true });
        await client.until(
            () => client.listings.some((item) => item.containerId === folder.id),
            "the blob listing to arrive unasked"
        );

        const listed = client.listings.find((item) => item.containerId === folder.id)!;
        expect(listed.blobs.map((blob) => blob.id)).toEqual([blobId]);

        // The bytes are asked for rather than pushed, because what a copy already holds is a fact
        // only the copy has: the same object is listed under every container that references it.
        client.send({ channel: "sync", type: "blobFetch", items: [{ blobId, containerId: folder.id }] });
        await client.until(
            () => client.pieces.some((piece) => piece.header.blobId === blobId && piece.header.last),
            "the file to arrive"
        );

        const mine = client.pieces.filter((piece) => piece.header.blobId === blobId);
        expect(Buffer.concat(mine.map((piece) => piece.bytes))).toEqual(bytes);
        expect(mine.at(-1)!.header.containerId).toBe(folder.id);
        expect(mine.at(-1)!.header.contentType).toBe("image/png");
        client.close();
    });

    it("says nothing about files to a client that did not ask for them", async () => {
        // A browser tab has a server and fetches a file when it draws one. Sending it a workspace's
        // worth of listings would be traffic nobody asked for on the socket a person is typing over.
        const folder = await containers.create(owner.id, {
            type: "directory",
            parentId: rootId,
            title: "quiet",
            icon: null,
            config: null
        });
        await upload(folder.id, owner.token, Buffer.from("quiet bytes"));

        const client = await connect(owner.token);
        await copied(client);
        expect(client.listings).toEqual([]);
        client.close();
    });

    it("refuses bytes reached through a container the reader cannot see", async () => {
        /*
         * The rule the HTTP route already enforces: a blob is reached **through** a container, and
         * knowing its id is not permission to read it. A fetch frame must not be a second door.
         */
        const mine = await containers.create(owner.id, {
            type: "directory",
            parentId: rootId,
            title: "private",
            icon: null,
            config: null
        });
        const blobId = await upload(mine.id, owner.token, Buffer.from("not yours"));

        const stranger = await connect(other.token);
        stranger.send({ channel: "sync", type: "containersSince", since: 0, blobs: true });
        stranger.send({ channel: "sync", type: "blobFetch", items: [{ blobId, containerId: mine.id }] });
        await stranger.until(() => stranger.refused.length > 0, "the refusal");

        expect(stranger.refused).toEqual([{ channel: "sync", type: "blobMissing", blobId, containerId: mine.id }]);
        expect(stranger.pieces).toEqual([]);
        stranger.close();
    });

    it("pushes the row again when a file is attached, which is what carries the new listing", async () => {
        /*
         * **Nothing said a container's files had changed.** `blob_reference` has no revision and the
         * container row was not written when one was added, so attaching a file was a change no feed
         * reported — invisible while a listing was fetched on demand, and fatal once it is pushed,
         * because a push only ever fires for a row that moved. `BlobService.touch` is the fix and
         * this is what says it works.
         */
        const folder = await containers.create(owner.id, {
            type: "directory",
            parentId: rootId,
            title: "gains a file",
            icon: null,
            config: null
        });

        const client = await connect(owner.token);
        client.send({ channel: "sync", type: "containersSince", since: 0, blobs: true });
        await client.waitFor((batches) => batches.some((batch) => batch.complete), "the copy to complete");
        // Told that it holds nothing, rather than told nothing (ADR 0158): an empty listing is how a
        // copy learns that a last attachment went, and how it tells "no files" from "never told".
        // Waited for rather than read at `complete`: a page's listings go out *behind* its rows
        // (`pushCopy` announces after the frame that says complete), so reading them the moment the
        // copy completes was a race the listing usually won and once, in a serial run, did not.
        await client.until(
            () => client.listings.some((item) => item.containerId === folder.id),
            "the empty listing of a folder with no files"
        );
        const before = client.listings.filter((item) => item.containerId === folder.id);
        expect(before.every((item) => item.blobs.length === 0)).toBe(true);

        await upload(folder.id, owner.token, Buffer.from("attached later"));

        await client.until(
            () => client.listings.some((item) => item.containerId === folder.id && item.blobs.length > 0),
            "the listing of a container that gained a file"
        );
        client.close();
    });
});

/**
 * **A render token may photograph one container, and may not use the socket to read the account.**
 *
 * ADR 0006's credential is an ordinary access token with one container in it, handed to a page that
 * then mounts that container's plugin — so it sits, by design, where code the platform did not write
 * can read it. `enforceScope` narrows it on HTTP and `SyncHub` narrows it on `subscribe` and refuses
 * it every `update`, both with the reason written next to them.
 *
 * The three frames added after those guards asked only which account the connection belonged to, and
 * between them they are the whole of it: `containersSince` is the readable set by construction,
 * `blobFetch` reads any file that set can reach, and `request` writes. This is the regression test
 * for all three, and for the export still working — the point is a door closed, not a page broken.
 */
describe("a render token on the socket (ADR 0006)", () => {
    async function render(containerId: string): Promise<string> {
        return signRenderToken(config, {
            userId: owner.id,
            role: "member",
            containerId,
            familyId: `render:${containerId}`
        });
    }

    it("is refused the three frames that name no container, and keeps the one that does", async () => {
        const photographed = await containers.create(owner.id, {
            type: "directory",
            parentId: rootId,
            title: "the one being exported",
            icon: null,
            config: null
        });
        const elsewhere = await containers.create(owner.id, {
            type: "directory",
            parentId: rootId,
            title: "not part of the export",
            icon: null,
            config: null
        });

        const client = await connect(await render(photographed.id));
        try {
            // 1. The whole account, asked for as a copy.
            client.send({ channel: "sync", type: "containersSince", since: 0, blobs: true });
            await client.until(() => client.errors.length >= 1, "the copy to be refused");
            expect(client.errors[0]!.code).toBe("forbidden");
            expect(client.rows()).toEqual([]);
            expect(client.listings).toEqual([]);

            // 2. Somebody's file, asked for by naming a pair.
            client.send({
                channel: "sync",
                type: "blobFetch",
                items: [{ blobId: elsewhere.id, containerId: elsewhere.id }]
            });
            await client.until(() => client.errors.length >= 2, "the fetch to be refused");
            expect(client.errors[1]!.code).toBe("forbidden");
            expect(client.pieces).toEqual([]);

            // 3. A write, which HTTP refuses this credential outright.
            client.send({
                channel: "system",
                type: "request",
                id: "render-write-01",
                op: "containerUpdate",
                containerId: elsewhere.id,
                body: { title: "renamed by a render token" }
            });
            await client.until(
                () => client.errors.some((error) => error.replyTo === "render-write-01"),
                "the write to be refused"
            );
            // An `error`, never a `response`: the rule the client depends on is that an error means
            // nothing happened (ADR 0138), and here nothing did.
            expect(client.answers).toEqual([]);
            expect((await containers.get(owner.id, elsewhere.id)).title).toBe("not part of the export");

            // And the frame an export actually sends still works, or this has broken the feature it
            // was protecting rather than the hole in it.
            client.send({ channel: "sync", type: "subscribe", containerId: photographed.id, kind: "content" });
            await client.until(() => client.subscribed.includes(photographed.id), "the export's subscribe");
        } finally {
            client.close();
        }
    });
});
