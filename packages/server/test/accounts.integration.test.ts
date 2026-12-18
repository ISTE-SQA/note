import { sql } from "drizzle-orm";
import { LoroDoc } from "loro-crdt";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import { loadConfig, type Config } from "../src/config.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { identities, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";

/**
 * The Milestone 7 spine (ADR 0010): a container type that has to be configured, the credentials that
 * come with it, content written by a service, and the platform forwarding an action to a plugin's own
 * backend.
 *
 * Both fixtures are real `node:http` servers — one serving the plugin manifest, one standing in for
 * the plugin's service — because the two things most worth proving here are that a password never
 * comes back out through any route a browser can call, and that the platform authenticates itself to
 * a service that is entitled to refuse it.
 */
const prefix = `acct-${Date.now()}`;
const password = "test-password-not-secret";
const pluginId = "dev.note.acct";

let config: Config;
let app: App;
let db: Database;
let close: () => Promise<void>;
let origin: Server;
let originUrl: string;
let backend: Server;
let backendUrl: string;
/** What the instance permitted before this suite turned upstream search on. Restored in `afterAll`. */
let upstreamWas: boolean | undefined;

type Forwarded = { body: unknown; authorization: string | undefined };

/** What the fake plugin service saw last, whatever it was. See {@link forwarded} before using it. */
let lastCall: Forwarded | undefined;

/**
 * The last call **for one action**, which is almost always what an assertion here means.
 *
 * `lastCall` is a single slot and this plugin subscribes to `container.changed`, so every container
 * any test in this file creates eventually knocks on the same fake server — and the background
 * indexer then asks it for `container.toText`. One of those landing between a call and the assertion
 * about it fails the suite about *permissions*, or about *sending*, for a reason that has nothing to
 * do with either; it did on 2026-08-25, about one run in three. It is the same hazard
 * {@link neverForwarded} was written for, on the positive side.
 */
const callsByAction = new Map<string, Forwarded>();

/**
 * Every call the fake service saw, in order, never cleared.
 *
 * For the one claim neither slot above can settle: that a `container.toText` was not forwarded. The
 * indexer sends exactly that action to this service for every container the suite creates, so "no
 * call named it" fails whenever one lands during the test, which CI saw on 2026-12-18. A test that
 * needs this puts a marker of its own in the payload, which the route forwards unchanged and the
 * indexer never sends, and asks whether the marker arrived: {@link neverReached}.
 */
const everyCall: Forwarded[] = [];

/** That no call carrying `marker` anywhere in its body reached the plugin's service. */
function neverReached(marker: string): void {
    expect(everyCall.filter((call) => JSON.stringify(call.body).includes(marker))).toEqual([]);
}

function forwarded(action: string): Forwarded | undefined {
    return callsByAction.get(action);
}

/**
 * That no RPC for `action` reached the plugin's service.
 *
 * Not `lastCall === undefined`, which is what these assertions used to say. This plugin subscribes
 * to `container.changed`, so **every** container any test in this file creates eventually knocks on
 * the same fake server, and one of those landing between the call and the assertion failed the suite
 * about permissions for a reason that had nothing to do with permissions. Naming the action is both
 * more robust and more exact: "the platform did not forward this" is the claim.
 */
function neverForwarded(action: string): void {
    expect((lastCall?.body as { action?: string } | undefined)?.action).not.toBe(action);
}
/** Flipped by a test to make the service refuse, so the platform's error path is exercised. */
let backendFails = false;
/**
 * What the fake service answers, per action.
 *
 * Everything answered `{ sent: true }` while `send` was the only action worth forwarding. The two
 * upstream doors (ADR 0062) have answers of their own shape, and the interesting cases are all about
 * a service answering *badly* — so this is settable rather than fixed.
 */
const backendAnswers = new Map<string, unknown>();

const owner = { id: uuidv7(), email: `${prefix}-owner@example.test`, token: "" };
const stranger = { id: uuidv7(), email: `${prefix}-stranger@example.test`, token: "" };

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

async function createUser(user: { id: string; email: string }, role: "admin" | "member"): Promise<void> {
    await db.insert(users).values({
        id: user.id,
        email: user.email,
        displayName: user.email,
        role,
        passwordHash: await hashPassword(password)
    });
    await db.insert(identities).values({ id: uuidv7(), userId: user.id, provider: "local", subject: user.id });
}

async function login(user: { email: string }): Promise<string> {
    const response = await app.server.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { email: user.email, password }
    });
    expect(response.statusCode).toBe(200);
    return response.json().accessToken as string;
}

async function readBody(request: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
        chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks).toString("utf8");
}

/** The user's private root, and an account container inside it. */
async function makeAccount(): Promise<{ rootId: string; accountId: string }> {
    const roots = await app.server.inject({ method: "GET", url: "/api/containers/roots", headers: auth(owner.token) });
    const rootId = roots.json()[0].id as string;
    const created = await app.server.inject({
        method: "POST",
        url: "/api/containers",
        headers: auth(owner.token),
        payload: {
            type: "acct-account",
            parentId: rootId,
            title: "Work mail",
            config: { host: "imap.example.test", username: "alice", password: "hunter2" }
        }
    });
    expect(created.statusCode).toBe(201);
    return { rootId, accountId: created.json().id as string };
}

beforeAll(async () => {
    backend = createServer((request, response) => {
        void (async () => {
            lastCall = {
                body: JSON.parse((await readBody(request)) || "{}"),
                authorization: request.headers.authorization
            };
            callsByAction.set((lastCall.body as { action?: string }).action ?? "", lastCall);
            everyCall.push(lastCall);
            if (backendFails) {
                response.writeHead(500, { "content-type": "application/json" });
                response.end(JSON.stringify({ error: "nope" }));
                return;
            }
            const action = (lastCall.body as { action?: string }).action ?? "";
            const answer = backendAnswers.has(action) ? backendAnswers.get(action) : { sent: true };
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ result: answer }));
        })();
    });
    await new Promise<void>((resolve) => backend.listen(0, "127.0.0.1", resolve));
    backendUrl = `http://127.0.0.1:${(backend.address() as AddressInfo).port}`;

    origin = createServer((request, response) => {
        if ((request.url ?? "").startsWith("/plugin.json")) {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(
                JSON.stringify({
                    id: pluginId,
                    version: "1.0.0",
                    name: "Account fixture",
                    icon: "mail",
                    backend: { baseUrl: backendUrl, events: ["container.changed"] },
                    containerTypes: [
                        {
                            type: "acct-account",
                            name: "Account",
                            icon: "mail",
                            creatableIn: ["directory"],
                            contains: ["acct-message", "acct-grid", "acct-folder"],
                            structural: true,
                            requiresConfiguration: true,
                            configSchema: {
                                type: "object",
                                properties: {
                                    host: { type: "string" },
                                    username: { type: "string" },
                                    password: { type: "string" }
                                }
                            },
                            secrets: ["password"],
                            actions: [
                                { id: "send", name: "Send", permission: "edit" },
                                { id: "folder.refresh", name: "Refresh", permission: "view" }
                            ]
                        },
                        {
                            type: "acct-message",
                            name: "Message",
                            icon: "mail",
                            creatableIn: ["acct-account"],
                            offered: false,
                            contains: [],
                            crdt: { schema: "document@1" }
                        },
                        {
                            // A layout the platform does **not** own, which is the whole point of the
                            // CRDT write route: markdown has `PUT /content` and this has nothing else.
                            type: "acct-grid",
                            name: "Grid",
                            icon: "table",
                            creatableIn: ["acct-account"],
                            offered: false,
                            contains: [],
                            crdt: { schema: "acct-grid@1" }
                        },
                        {
                            // What a mirror makes: its `config` is where upstream the service acts,
                            // with the account's credential (security review 2026-12-14, H4).
                            type: "acct-folder",
                            name: "Folder",
                            icon: "folder",
                            creatableIn: ["acct-account"],
                            offered: false,
                            contains: [],
                            derived: true
                        }
                    ]
                })
            );
            return;
        }
        response.writeHead(404, { "content-type": "text/plain" });
        response.end("not found");
    });
    await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
    originUrl = `http://127.0.0.1:${(origin.address() as AddressInfo).port}`;

    config = loadConfig({
        ...process.env,
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        AUTH_SECRET: "test-secret-that-is-long-enough-for-the-checks",
        DATABASE_URL: process.env.DATABASE_URL ?? "postgres://note:note@127.0.0.1:5432/note",
        PLUGIN_BOOTSTRAP_URLS: ""
    } as NodeJS.ProcessEnv);

    const owned = createDatabase(config);
    db = owned.db;
    close = owned.close;
    app = await buildApp(config, { db });

    await createUser(owner, "admin");
    await createUser(stranger, "member");
    owner.token = await login(owner);
    stranger.token = await login(stranger);

    const installed = await app.server.inject({
        method: "POST",
        url: "/api/plugins",
        headers: auth(owner.token),
        payload: { url: originUrl }
    });
    expect(installed.statusCode).toBe(201);

    /**
     * The upstream doors below are off on a fresh instance (ADR 0062), so this suite has to turn them
     * on to have anything to test — which is itself worth knowing about the feature.
     *
     * **Written back in `afterAll`, and this is the only suite that writes it.** `instance_settings`
     * is one row for the whole deployment and therefore the one thing here that cannot hide behind
     * this file's `prefix` (see `vitest.config.ts` on why the suites can share a Postgres). Two
     * suites moving it would be a coin toss, and a run against a development database would leave
     * that instance permitting something its administrator had switched off. The gate itself is
     * proved in `instance-settings.test.ts`, which touches no database at all.
     */
    upstreamWas = (await app.server.instanceSettings.read()).upstreamSearch;
    await app.server.instanceSettings.update(owner.id, { upstreamSearch: true });
});

afterAll(async () => {
    if (app?.server && upstreamWas !== undefined) {
        await app.server.instanceSettings.update(owner.id, { upstreamSearch: upstreamWas });
    }
    if (db) {
        const ids = sql`(select id from "user" where email like ${`${prefix}%`})`;
        await db.execute(
            sql`delete from container_secret where container_id in (select id from container where owner_id in ${ids})`
        );
        await db.execute(sql`delete from container where owner_id in ${ids}`);
        await db.execute(sql`delete from session where user_id in ${ids}`);
        await db.execute(sql`delete from identity where user_id in ${ids}`);
        await db.execute(sql`delete from "user" where email like ${`${prefix}%`}`);
        await db.execute(sql`delete from plugin where id = ${pluginId}`);
    }
    await app?.close();
    await close?.();
    await new Promise<void>((resolve) => origin.close(() => resolve()));
    await new Promise<void>((resolve) => backend.close(() => resolve()));
});

async function serviceToken(): Promise<string> {
    const issued = await app.server.inject({
        method: "POST",
        url: `/api/plugins/${pluginId}/token`,
        headers: auth(owner.token)
    });
    expect(issued.statusCode).toBe(201);
    return issued.json().token as string;
}

describe("configuring an account", () => {
    it("keeps the password out of the container and out of every reply", async () => {
        const { accountId } = await makeAccount();

        const fetched = await app.server.inject({
            method: "GET",
            url: `/api/containers/${accountId}`,
            headers: auth(owner.token)
        });
        const container = fetched.json();
        expect(container.config).toEqual({ host: "imap.example.test", username: "alice" });
        // The whole point: not merely absent from this shape, absent from the row.
        expect(JSON.stringify(container)).not.toContain("hunter2");

        const status = await app.server.inject({
            method: "GET",
            url: `/api/containers/${accountId}/secrets/status`,
            headers: auth(owner.token)
        });
        expect(status.json()).toEqual({ names: ["password"] });
    });

    it("refuses to hand a value to a browser, however it asks", async () => {
        const { accountId } = await makeAccount();
        const asUser = await app.server.inject({
            method: "GET",
            url: `/api/containers/${accountId}/secrets`,
            headers: auth(owner.token)
        });
        // The route takes a service token only, so a user's access token is not a credential for it.
        expect(asUser.statusCode).toBe(401);
    });

    it("gives the values to the plugin's own service", async () => {
        const { accountId } = await makeAccount();
        const token = await serviceToken();
        const read = await app.server.inject({
            method: "GET",
            url: `/api/containers/${accountId}/secrets`,
            headers: auth(token)
        });
        expect(read.statusCode).toBe(200);
        expect(read.json()).toEqual({ secrets: { password: "hunter2" } });
    });

    it("leaves a stored secret alone when the field comes back empty", async () => {
        const { accountId } = await makeAccount();
        const token = await serviceToken();
        const patched = await app.server.inject({
            method: "PATCH",
            url: `/api/containers/${accountId}`,
            headers: auth(owner.token),
            payload: { config: { host: "imap2.example.test", username: "alice", password: "" } }
        });
        expect(patched.statusCode).toBe(200);
        expect(patched.json().config.host).toBe("imap2.example.test");

        const read = await app.server.inject({
            method: "GET",
            url: `/api/containers/${accountId}/secrets`,
            headers: auth(token)
        });
        expect(read.json().secrets.password).toBe("hunter2");
    });
});

describe("content written by a service", () => {
    it("fills a mirrored container, and the text projection reads it back", async () => {
        const { rootId, accountId } = await makeAccount();
        const token = await serviceToken();

        const message = await app.server.inject({
            method: "POST",
            url: "/api/containers",
            headers: auth(token),
            payload: { type: "acct-message", parentId: accountId, title: "Re: lunch" }
        });
        expect(message.statusCode).toBe(201);
        const messageId = message.json().id as string;

        const written = await app.server.inject({
            method: "PUT",
            url: `/api/containers/${messageId}/content`,
            headers: auth(token),
            payload: { text: "Yes — one o'clock works.", mode: "replace" }
        });
        expect(written.statusCode).toBe(200);
        expect(written.json().written).toBeGreaterThan(0);

        const text = await app.server.inject({
            method: "GET",
            url: `/api/containers/${messageId}/text`,
            headers: auth(owner.token)
        });
        expect(text.json().text).toContain("one o'clock");

        /*
         * The batch, asked by the service itself: its own container answered, the user's root — which
         * is not of a type it owns — left out, exactly as the single route refuses it. This route
         * read a user principal for every caller and answered a service with a 500.
         */
        const batched = await app.server.inject({
            method: "GET",
            url: `/api/containers/texts?ids=${messageId},${rootId}`,
            headers: auth(token)
        });
        expect(batched.statusCode).toBe(200);
        const items = batched.json().items as { id: string; text: string }[];
        expect(items.map((item) => item.id)).toEqual([messageId]);
        expect(items[0]?.text).toContain("one o'clock");
    });

    /**
     * Created **with** its text, which is written before the change event goes out. As two requests the
     * event came between them, and a window that read the new message on hearing of it read it empty.
     */
    it("writes the text given with a create before announcing the container", async () => {
        const { accountId } = await makeAccount();
        const token = await serviceToken();

        // The order things happened in, by the write finishing and the event going out.
        const order: string[] = [];
        const writer = app.server.contentWriter;
        const apply = writer.apply.bind(writer);
        writer.apply = async (...args) => {
            const written = await apply(...args);
            order.push("written");
            return written;
        };
        const stop = app.server.containerService.onChange((event) => {
            if (event.change === "created" && event.parentId === accountId) {
                order.push("created");
            }
        });
        try {
            const message = await app.server.inject({
                method: "POST",
                url: "/api/containers",
                headers: auth(token),
                payload: { type: "acct-message", parentId: accountId, title: "Hi", content: "Said **at once**." }
            });
            expect(message.statusCode).toBe(201);
            const content = await app.server.inject({
                method: "GET",
                url: `/api/containers/${message.json().id as string}/content`,
                headers: auth(owner.token)
            });
            expect(content.json().text).toBe("Said **at once**.");
        } finally {
            stop();
            writer.apply = apply;
        }
        expect(order).toEqual(["written", "created"]);
    });

    it("refuses text with a create for a type whose content is not markdown, and makes nothing", async () => {
        const { accountId } = await makeAccount();
        const token = await serviceToken();

        const grid = await app.server.inject({
            method: "POST",
            url: "/api/containers",
            headers: auth(token),
            payload: { type: "acct-grid", parentId: accountId, title: "Grid", content: "not a grid" }
        });
        expect(grid.statusCode).toBe(400);
        const children = await app.server.inject({
            method: "GET",
            url: `/api/containers/${accountId}/children`,
            headers: auth(owner.token)
        });
        expect((children.json().items as { title: string }[]).map((item) => item.title)).not.toContain("Grid");
    });

    /**
     * The markdown back out, marks and all — what a mirror's reader draws from. `/text` is the
     * text projection with the syntax taken out, which is right for search and wrong for rendering.
     */
    it("reads the markdown back for a viewer, unlike the plain-text projection", async () => {
        const { accountId } = await makeAccount();
        const token = await serviceToken();

        const message = await app.server.inject({
            method: "POST",
            url: "/api/containers",
            headers: auth(token),
            payload: { type: "acct-message", parentId: accountId, title: "Formatting" }
        });
        const messageId = message.json().id as string;
        await app.server.inject({
            method: "PUT",
            url: `/api/containers/${messageId}/content`,
            headers: auth(token),
            payload: { text: "**bold** and `code`", mode: "replace" }
        });

        const content = await app.server.inject({
            method: "GET",
            url: `/api/containers/${messageId}/content`,
            headers: auth(owner.token)
        });
        expect(content.statusCode).toBe(200);
        expect(content.json().text).toBe("**bold** and `code`");

        const text = await app.server.inject({
            method: "GET",
            url: `/api/containers/${messageId}/text`,
            headers: auth(owner.token)
        });
        expect(text.json().text).toBe("bold and code");
    });

    /**
     * The bulk read a **search result list** draws from (ADR 0059).
     *
     * The same shape as the bodies above and the same silence: a plugin drawing its own rows — a chat
     * message as a face and a time — needs the container behind each hit, and one request per row is a
     * round trip per row to put one list up.
     */
    it("reads many containers at once, and leaves out the ones the caller may not read", async () => {
        const { accountId } = await makeAccount();
        const token = await serviceToken();
        const ids: string[] = [];
        for (const title of ["First", "Second"]) {
            const message = await app.server.inject({
                method: "POST",
                url: "/api/containers",
                headers: auth(token),
                payload: { type: "acct-message", parentId: accountId, title }
            });
            ids.push(message.json().id as string);
        }

        const together = await app.server.inject({
            method: "GET",
            url: `/api/containers/batch?ids=${ids.join(",")},${crypto.randomUUID()}`,
            headers: auth(owner.token)
        });

        expect(together.statusCode).toBe(200);
        // The id that does not exist is simply not in the answer — the same rule, so that "you may not
        // read it" and "there is nothing there" are one response rather than two.
        expect(
            together
                .json()
                .items.map((item: { title: string }) => item.title)
                .sort()
        ).toEqual(["First", "Second"]);

        // An entry that cannot be an id at all is left out the same way, rather than failing the
        // whole batch on the database refusing a malformed uuid.
        const malformed = await app.server.inject({
            method: "GET",
            url: `/api/containers/batch?ids=${ids.join(",")},not-an-id`,
            headers: auth(owner.token)
        });
        expect(malformed.statusCode).toBe(200);
        expect(malformed.json().items).toHaveLength(2);

        const refused = await app.server.inject({
            method: "GET",
            url: `/api/containers/batch?ids=${ids.join(",")}`,
            headers: auth(stranger.token)
        });
        expect(refused.statusCode).toBe(200);
        expect(refused.json().items).toEqual([]);
    });

    /**
     * The bulk read a transcript draws from. One request for a page of a room, rather than one per
     * line of it — and it has to keep the same silence about what the caller may not see.
     */
    it("reads many bodies at once, and leaves out the ones the caller may not read", async () => {
        const { accountId } = await makeAccount();
        const token = await serviceToken();
        const ids: string[] = [];
        for (const [index, text] of ["first", "second", "third"].entries()) {
            const message = await app.server.inject({
                method: "POST",
                url: "/api/containers",
                headers: auth(token),
                payload: { type: "acct-message", parentId: accountId, title: `Message ${index}` }
            });
            const id = message.json().id as string;
            ids.push(id);
            await app.server.inject({
                method: "PUT",
                url: `/api/containers/${id}/content`,
                headers: auth(token),
                payload: { text, mode: "replace" }
            });
        }

        const together = await app.server.inject({
            method: "GET",
            url: `/api/containers/contents?ids=${ids.join(",")}`,
            headers: auth(owner.token)
        });
        expect(together.statusCode).toBe(200);
        expect(
            new Map(together.json().items.map((item: { id: string; text: string }) => [item.id, item.text]))
        ).toEqual(
            new Map([
                [ids[0], "first"],
                [ids[1], "second"],
                [ids[2], "third"]
            ])
        );

        // Not "" and not an error: absent, exactly as an unreadable child is absent from a listing.
        const refused = await app.server.inject({
            method: "GET",
            url: `/api/containers/contents?ids=${ids.join(",")}`,
            headers: auth(stranger.token)
        });
        expect(refused.statusCode).toBe(200);
        expect(refused.json().items).toEqual([]);
    });

    /*
     * ---------------------------------------------------------------------------------------------
     * The batched reads a **copy** is made of (ADR 0132).
     *
     * The two above serve a screen; these four serve the desktop walk, which asked four requests per
     * container and so cost ~235,000 of them for one pass over this instance's 58,595. What is being
     * checked here is the half a fake server cannot check: that batching did not become a way to read
     * past the ACL. Each answers exactly what its single-container route would, for exactly the
     * containers that route would answer for, and is **silent** about the rest.
     * ---------------------------------------------------------------------------------------------
     */

    it("reads many text projections at once, and leaves out the ones the caller may not read", async () => {
        const { rootId, accountId } = await makeAccount();
        const token = await serviceToken();
        const ids: string[] = [];
        for (const title of ["Alpha", "Beta"]) {
            const message = await app.server.inject({
                method: "POST",
                url: "/api/containers",
                headers: auth(token),
                payload: { type: "acct-message", parentId: accountId, title }
            });
            ids.push(message.json().id as string);
        }
        /*
         * **And one of a layout the platform reads itself**, because the two kinds take different
         * branches and the batch prepares them differently: `document@1` is keyed on its CRDT log
         * position, so a batched read looks that position up for the whole batch in one query. A
         * container whose prefetched version disagreed with the one the single route reads would
         * answer out of the wrong cache entry, and only a comparison across both routes shows it.
         */
        const document = await app.server.inject({
            method: "POST",
            url: "/api/containers",
            headers: auth(owner.token),
            payload: { type: "document", parentId: rootId, title: `${prefix}-projected` }
        });
        expect(document.statusCode).toBe(201);
        ids.push(document.json().id as string);

        const together = await app.server.inject({
            method: "GET",
            url: `/api/containers/texts?ids=${ids.join(",")},${crypto.randomUUID()}`,
            headers: auth(owner.token)
        });
        expect(together.statusCode).toBe(200);
        const items = together.json().items as { id: string; text: string; source: string; truncated: boolean }[];
        expect(items.map((item) => item.id).sort()).toEqual([...ids].sort());
        // The added container is read by the platform rather than by a service, so the comparison
        // below covers a projection whose cache key names a CRDT log position.
        expect(items.find((item) => item.id === ids[2])?.source).toBe("document");
        // The same answer the single route gives, field for field — the walk files these under that
        // route's URL, so a difference here would be a copy that disagrees with the server.
        for (const id of ids) {
            const alone = await app.server.inject({
                method: "GET",
                url: `/api/containers/${id}/text`,
                headers: auth(owner.token)
            });
            const found = items.find((item) => item.id === id)!;
            // Field for field against the single route, minus the `id` the batch adds to say which
            // container each item is: the walk files these under that route's URL, so any difference
            // would be a copy that quietly disagrees with the server it came from.
            expect({ text: found.text, source: found.source, truncated: found.truncated }).toEqual(alone.json());
        }

        const refused = await app.server.inject({
            method: "GET",
            url: `/api/containers/texts?ids=${ids.join(",")}`,
            headers: auth(stranger.token)
        });
        expect(refused.statusCode).toBe(200);
        expect(refused.json().items).toEqual([]);
    });

    /**
     * The batch's own lookups are done for the batch (2026-09-10), which means the loop reads its
     * rows out of a map rather than from the database — so what it does about an id that is *not* in
     * that map is now the guard rather than an incidental `catch`. Three ways to be absent, in one
     * request: refused, never existed, and readable-but-of-a-type this instance cannot describe.
     */
    it("answers a mixed batch of snapshots with exactly the ones it may read", async () => {
        const { rootId, accountId } = await makeAccount();
        const token = await serviceToken();
        const message = await app.server.inject({
            method: "POST",
            url: "/api/containers",
            headers: auth(token),
            payload: { type: "acct-message", parentId: accountId, title: "Mixed" }
        });
        const mine = message.json().id as string;
        await app.server.inject({
            method: "PUT",
            url: `/api/containers/${mine}/content`,
            headers: auth(token),
            payload: { text: "some words", mode: "replace" }
        });
        const document = await app.server.inject({
            method: "POST",
            url: "/api/containers",
            headers: auth(owner.token),
            payload: { type: "document", parentId: rootId, title: `${prefix}-mixed` }
        });
        const readable = [mine, document.json().id as string];

        const together = await app.server.inject({
            method: "GET",
            url: `/api/containers/crdt?kind=content&ids=${readable.join(",")},${crypto.randomUUID()}`,
            headers: auth(owner.token)
        });
        expect(together.statusCode).toBe(200);
        const body = together.json() as { items: { id: string; snapshot: string }[]; remaining: string[] };
        expect(body.items.map((item) => item.id).sort()).toEqual([...readable].sort());
        // A short answer is not a cut-short one: `remaining` is only ever the byte budget speaking.
        expect(body.remaining).toEqual([]);

        // And the same bytes the single-container route hands back, which is what the copy files
        // under that route's meaning.
        const alone = await app.server.inject({
            method: "GET",
            url: `/api/containers/${mine}/crdt?kind=content`,
            headers: auth(owner.token)
        });
        const found = body.items.find((item) => item.id === mine)!;
        /*
         * The same document, not the same bytes. Both routes export the one in memory, and its
         * encoding moves when anything reads it: the settle hook, 400 ms after the write, opens the
         * tree roots, and an export after that carries three empty maps an export before it does not.
         * Whether the settle lands between these two requests is timing, so bytes made this flaky;
         * the version and the text are what the copy relies on.
         */
        const decoded = (snapshot: string) => {
            const doc = new LoroDoc();
            doc.import(Buffer.from(snapshot, "base64"));
            return { version: doc.oplogVersion().toJSON(), text: doc.getText("content").toString() };
        };
        expect(decoded(found.snapshot)).toEqual(decoded(alone.json().snapshot));
        expect(decoded(found.snapshot).text).toBe("some words");

        const stranger_ = await app.server.inject({
            method: "GET",
            url: `/api/containers/crdt?kind=content&ids=${readable.join(",")}`,
            headers: auth(stranger.token)
        });
        expect(stranger_.json().items).toEqual([]);
    });

    it("reads many blob listings at once, and leaves out the ones the caller may not read", async () => {
        const { accountId } = await makeAccount();
        const token = await serviceToken();
        const message = await app.server.inject({
            method: "POST",
            url: "/api/containers",
            headers: auth(token),
            payload: { type: "acct-message", parentId: accountId, title: "With none" }
        });
        const id = message.json().id as string;

        const together = await app.server.inject({
            method: "GET",
            url: `/api/containers/blobs?ids=${id},${crypto.randomUUID()}`,
            headers: auth(owner.token)
        });
        expect(together.statusCode).toBe(200);
        // The empty list is the ordinary answer and has to be *present*: "this container references
        // no blobs" and "we did not ask about this container" are different facts to the walk.
        expect(together.json().items).toEqual([{ id, blobs: [] }]);

        const refused = await app.server.inject({
            method: "GET",
            url: `/api/containers/blobs?ids=${id}`,
            headers: auth(stranger.token)
        });
        expect(refused.statusCode).toBe(200);
        expect(refused.json().items).toEqual([]);
    });

    it("lists the children of many parents at once, each with its own cursor", async () => {
        const { accountId } = await makeAccount();
        const token = await serviceToken();
        for (const title of ["One", "Two", "Three"]) {
            await app.server.inject({
                method: "POST",
                url: "/api/containers",
                headers: auth(token),
                payload: { type: "acct-message", parentId: accountId, title }
            });
        }

        const together = await app.server.inject({
            method: "GET",
            url: `/api/containers/children?parents=${accountId}&limit=2`,
            headers: auth(owner.token)
        });
        expect(together.statusCode).toBe(200);
        const [page] = together.json().items as { id: string; items: unknown[]; nextCursor: string | null }[];
        expect(page!.id).toBe(accountId);
        expect(page!.items).toHaveLength(2);
        // Per parent, which is what lets the caller page the wide ones individually afterwards rather
        // than the answer's size depending on which parents were asked together.
        expect(page!.nextCursor).toBeTruthy();

        const refused = await app.server.inject({
            method: "GET",
            url: `/api/containers/children?parents=${accountId}`,
            headers: auth(stranger.token)
        });
        expect(refused.statusCode).toBe(200);
        expect(refused.json().items).toEqual([]);
    });

    it("reads many snapshots at once, and leaves out the ones the caller may not read", async () => {
        const { accountId } = await makeAccount();
        const token = await serviceToken();
        const message = await app.server.inject({
            method: "POST",
            url: "/api/containers",
            headers: auth(token),
            payload: { type: "acct-message", parentId: accountId, title: "A message" }
        });
        const id = message.json().id as string;
        await app.server.inject({
            method: "PUT",
            url: `/api/containers/${id}/content`,
            headers: auth(token),
            payload: { text: "some words", mode: "replace" }
        });

        const together = await app.server.inject({
            method: "GET",
            url: `/api/containers/crdt?ids=${id}&kind=content`,
            headers: auth(owner.token)
        });
        expect(together.statusCode).toBe(200);
        const body = together.json() as { items: { id: string; snapshot: string }[]; remaining: string[] };
        expect(body.items).toHaveLength(1);
        expect(body.items[0]!.id).toBe(id);
        expect(body.items[0]!.snapshot.length).toBeGreaterThan(0);
        /*
         * Empty, and it is not decoration: `remaining` is how a caller learns the byte budget cut the
         * answer short. One that read it as a refusal — or did not read it at all — would copy part of
         * a workspace and report that it had copied all of it.
         */
        expect(body.remaining).toEqual([]);

        const refused = await app.server.inject({
            method: "GET",
            url: `/api/containers/crdt?ids=${id}&kind=content`,
            headers: auth(stranger.token)
        });
        expect(refused.statusCode).toBe(200);
        expect(refused.json().items).toEqual([]);
    });

    it("tells a stranger nothing about a container's markdown", async () => {
        const { accountId } = await makeAccount();
        const token = await serviceToken();
        const message = await app.server.inject({
            method: "POST",
            url: "/api/containers",
            headers: auth(token),
            payload: { type: "acct-message", parentId: accountId, title: "Private" }
        });
        const refused = await app.server.inject({
            method: "GET",
            url: `/api/containers/${message.json().id}/content`,
            headers: auth(stranger.token)
        });
        expect(refused.statusCode).toBe(404);
    });

    it("refuses a type whose content is not markdown", async () => {
        const { accountId } = await makeAccount();
        const token = await serviceToken();
        const refused = await app.server.inject({
            method: "PUT",
            url: `/api/containers/${accountId}/content`,
            headers: auth(token),
            payload: { text: "not for you", mode: "replace" }
        });
        expect(refused.statusCode).toBe(400);
    });
});

/**
 * The layout the platform does **not** own, written by the plugin that does (2026-08-24).
 *
 * `PUT /content` is markdown and nothing else, and `GET /crdt` reads any layout — so between them was
 * a gap the shape of every type with a schema of its own, and a browser was the only thing that could
 * write one. That is why the assistant could create a `table` of the right size and never put a
 * number in it, and it is why this route exists.
 */
describe("a layout of a plugin's own, written by a service", () => {
    /** A document with one thing in it, as the update a peer would send. */
    function update(text: string, from?: LoroDoc): { bytes: Uint8Array; doc: LoroDoc } {
        const doc = from ?? new LoroDoc();
        const version = doc.version();
        doc.getText("cell").insert(doc.getText("cell").length, text);
        doc.commit();
        return { bytes: doc.export({ mode: "update", from: version }), doc };
    }

    async function makeGrid(token: string): Promise<string> {
        const { accountId } = await makeAccount();
        const created = await app.server.inject({
            method: "POST",
            url: "/api/containers",
            headers: auth(token),
            payload: { type: "acct-grid", parentId: accountId, title: "Figures" }
        });
        expect(created.statusCode).toBe(201);
        return created.json().id as string;
    }

    it("applies the update, and reads back what it wrote", async () => {
        const token = await serviceToken();
        const gridId = await makeGrid(token);
        const { bytes } = update("Paris");

        const written = await app.server.inject({
            method: "PUT",
            url: `/api/containers/${gridId}/crdt`,
            headers: auth(token),
            payload: { kind: "content", update: Buffer.from(bytes).toString("base64") }
        });
        expect(written.statusCode).toBe(200);
        expect(written.json().applied).toBeGreaterThan(0);

        const read = await app.server.inject({
            method: "GET",
            url: `/api/containers/${gridId}/crdt`,
            headers: auth(token)
        });
        expect(read.statusCode).toBe(200);
        expect(read.json().schema).toBe("acct-grid@1");
        const back = new LoroDoc();
        back.import(Uint8Array.from(Buffer.from(read.json().snapshot as string, "base64")));
        expect(back.getText("cell").toString()).toBe("Paris");
    });

    /**
     * The property that makes it an *update* rather than a snapshot: a second writer's change is
     * merged, not overwritten. A service that read the document a second ago and pushed its whole
     * state back would silently undo whoever was typing.
     */
    it("merges with a change made after it read", async () => {
        const token = await serviceToken();
        const gridId = await makeGrid(token);

        const first = update("Paris");
        await app.server.inject({
            method: "PUT",
            url: `/api/containers/${gridId}/crdt`,
            headers: auth(token),
            payload: { kind: "content", update: Buffer.from(first.bytes).toString("base64") }
        });
        // A different peer, which is what a browser is: it has its own history of the same document.
        const other = new LoroDoc();
        other.import(first.doc.export({ mode: "snapshot" }));
        const second = update(" and Berlin", other);
        await app.server.inject({
            method: "PUT",
            url: `/api/containers/${gridId}/crdt`,
            headers: auth(token),
            payload: { kind: "content", update: Buffer.from(second.bytes).toString("base64") }
        });

        const read = await app.server.inject({
            method: "GET",
            url: `/api/containers/${gridId}/crdt`,
            headers: auth(token)
        });
        const back = new LoroDoc();
        back.import(Uint8Array.from(Buffer.from(read.json().snapshot as string, "base64")));
        expect(back.getText("cell").toString()).toBe("Paris and Berlin");
    });

    it("refuses a container whose type this service does not declare", async () => {
        const token = await serviceToken();
        // A `directory` is the platform's, not this plugin's. Not-found rather than forbidden, so a
        // service cannot use this route to learn which container ids exist.
        const { rootId } = await makeAccount();
        const folder = await app.server.inject({
            method: "POST",
            url: "/api/containers",
            headers: auth(owner.token),
            payload: { type: "directory", parentId: rootId, title: `${prefix}-elsewhere` }
        });
        expect(folder.statusCode).toBe(201);

        const refused = await app.server.inject({
            method: "PUT",
            url: `/api/containers/${folder.json().id}/crdt`,
            headers: auth(token),
            payload: { kind: "content", update: Buffer.from(update("nope").bytes).toString("base64") }
        });
        expect(refused.statusCode).toBe(404);
    });

    it("writes the content document only, never the tree (ADR 0112)", async () => {
        const token = await serviceToken();
        const gridId = await makeGrid(token);
        const refused = await app.server.inject({
            method: "PUT",
            url: `/api/containers/${gridId}/crdt`,
            headers: auth(token),
            payload: { kind: "tree", update: Buffer.from(update("nope").bytes).toString("base64") }
        });
        expect(refused.statusCode).toBe(400);
    });

    it("takes a service token and not a user's", async () => {
        const token = await serviceToken();
        const gridId = await makeGrid(token);
        const asUser = await app.server.inject({
            method: "PUT",
            url: `/api/containers/${gridId}/crdt`,
            headers: auth(owner.token),
            payload: { kind: "content", update: Buffer.from(update("nope").bytes).toString("base64") }
        });
        expect(asUser.statusCode).toBe(401);
    });
});

/**
 * The same bytes, carried by the create (ADR 0223): a pasted table is made filled, in one request,
 * rather than made empty, subscribed to and then written.
 */
describe("a layout of a plugin's own, written as the container is made", () => {
    function cells(text: string): string {
        const doc = new LoroDoc();
        doc.getText("cell").insert(0, text);
        doc.commit();
        return Buffer.from(doc.export({ mode: "update" })).toString("base64");
    }

    async function readCell(id: string): Promise<string> {
        const read = await app.server.inject({
            method: "GET",
            url: `/api/containers/${id}/crdt`,
            headers: auth(owner.token)
        });
        expect(read.statusCode).toBe(200);
        const back = new LoroDoc();
        back.import(Uint8Array.from(Buffer.from(read.json().snapshot as string, "base64")));
        return back.getText("cell").toString();
    }

    it("is there before anybody reads it, made by a person or by the plugin's service", async () => {
        const { accountId } = await makeAccount();
        for (const token of [owner.token, await serviceToken()]) {
            const created = await app.server.inject({
                method: "POST",
                url: "/api/containers",
                headers: auth(token),
                payload: { type: "acct-grid", parentId: accountId, title: "Figures", crdt: cells("Paris") }
            });
            expect(created.statusCode).toBe(201);
            expect(await readCell(created.json().id as string)).toBe("Paris");
        }
    });

    it("refuses bytes that are not a document, and makes no empty container", async () => {
        const { accountId } = await makeAccount();
        const refused = await app.server.inject({
            method: "POST",
            url: "/api/containers",
            headers: auth(owner.token),
            payload: {
                type: "acct-grid",
                parentId: accountId,
                title: "Garbage",
                crdt: Buffer.from("not a loro update").toString("base64")
            }
        });
        expect(refused.statusCode).toBe(400);
        const children = await app.server.inject({
            method: "GET",
            url: `/api/containers/${accountId}/children`,
            headers: auth(owner.token)
        });
        expect(children.json().items).toEqual([]);
    });

    it("takes markdown or a document, not both, and nothing for a type the platform writes", async () => {
        const { accountId } = await makeAccount();
        const both = await app.server.inject({
            method: "POST",
            url: "/api/containers",
            headers: auth(owner.token),
            payload: { type: "acct-message", parentId: accountId, title: "Both", content: "hi", crdt: cells("hi") }
        });
        expect(both.statusCode).toBe(400);

        const { rootId } = await makeAccount();
        const chat = await app.server.inject({
            method: "POST",
            url: "/api/containers",
            headers: auth(owner.token),
            payload: { type: "chat", parentId: rootId, title: "Rewritten", crdt: cells("I never said this") }
        });
        expect(chat.statusCode).toBe(400);
    });
});

/**
 * Security review 2026-12-14, H4: a mirror keeps its upstream locator in `config` and acts there with
 * the owner's credential, so a grantee may neither rewrite it nor make a row of the type with one.
 */
describe("the configuration of a container a mirror made", () => {
    /** An account with a folder in it, shared at `edit` with the stranger. */
    async function sharedFolder(): Promise<{ accountId: string; folderId: string }> {
        const { accountId } = await makeAccount();
        const folder = await app.server.inject({
            method: "POST",
            url: "/api/containers",
            headers: auth(owner.token),
            payload: { type: "acct-folder", parentId: accountId, title: "Work", config: { path: "Work" } }
        });
        expect(folder.statusCode).toBe(201);
        const shared = await app.server.inject({
            method: "PUT",
            url: `/api/containers/${accountId}/acl`,
            headers: auth(owner.token),
            payload: { grants: [{ subjectType: "user", subjectId: stranger.id, level: "edit" }] }
        });
        expect(shared.statusCode).toBeLessThan(300);
        return { accountId, folderId: folder.json().id as string };
    }

    const patch = (token: string, id: string, payload: Record<string, unknown>) =>
        app.server.inject({ method: "PATCH", url: `/api/containers/${id}`, headers: auth(token), payload });

    it("is not a grantee's to rewrite, though the owner and the service may", async () => {
        const { folderId } = await sharedFolder();
        expect((await patch(stranger.token, folderId, { config: { path: "INBOX" } })).statusCode).toBe(403);
        expect((await patch(stranger.token, folderId, { config: null })).statusCode).toBe(403);
        // What `edit` is for is untouched: a rename is still the grantee's to make.
        expect((await patch(stranger.token, folderId, { title: "Renamed" })).statusCode).toBe(200);

        expect((await patch(owner.token, folderId, { config: { path: "Work", seen: 1 } })).statusCode).toBe(200);
        const token = await serviceToken();
        expect((await patch(token, folderId, { config: { path: "Work", seen: 2 } })).statusCode).toBe(200);

        const read = await app.server.inject({
            method: "GET",
            url: `/api/containers/${folderId}`,
            headers: auth(owner.token)
        });
        expect(read.json().config).toEqual({ path: "Work", seen: 2 });
    });

    it("cannot be forged by a grantee making a row of the type", async () => {
        const { accountId } = await sharedFolder();
        const forged = await app.server.inject({
            method: "POST",
            url: "/api/containers",
            headers: auth(stranger.token),
            payload: { type: "acct-folder", parentId: accountId, title: "Inbox", config: { path: "INBOX" } }
        });
        expect(forged.statusCode).toBe(403);
        // A type the mirror does not make is still the grantee's to create, config and all.
        const message = await app.server.inject({
            method: "POST",
            url: "/api/containers",
            headers: auth(stranger.token),
            payload: { type: "acct-message", parentId: accountId, title: "Note", config: { tag: "x" } }
        });
        expect(message.statusCode).toBe(201);
    });

    it("is bounded in size for a person, owner included", async () => {
        const { accountId } = await makeAccount();
        const created = await app.server.inject({
            method: "POST",
            url: "/api/containers",
            headers: auth(owner.token),
            payload: { type: "acct-message", parentId: accountId, title: "Big", config: { blob: "x".repeat(70_000) } }
        });
        expect(created.statusCode).toBe(400);
        const small = await app.server.inject({
            method: "POST",
            url: "/api/containers",
            headers: auth(owner.token),
            payload: { type: "acct-message", parentId: accountId, title: "Small", config: { blob: "x" } }
        });
        expect(small.statusCode).toBe(201);
        const grown = await patch(owner.token, small.json().id as string, { config: { blob: "x".repeat(70_000) } });
        expect(grown.statusCode).toBe(400);
    });
});

describe("calling a plugin service", () => {
    it("checks the caller's permission, then forwards with the service's own token", async () => {
        const { accountId } = await makeAccount();
        const token = await serviceToken();
        lastCall = undefined;
        callsByAction.clear();

        const called = await app.server.inject({
            method: "POST",
            url: `/api/plugins/${pluginId}/rpc`,
            headers: auth(owner.token),
            payload: { containerId: accountId, action: "send", payload: { to: "bob@note.test" } }
        });
        expect(called.statusCode).toBe(200);
        expect(called.json()).toEqual({ result: { sent: true } });

        expect(forwarded("send")?.authorization).toBe(`Bearer ${token}`);
        // The envelope names the user, so the service never has to take that from the payload.
        expect(forwarded("send")?.body).toMatchObject({
            containerId: accountId,
            action: "send",
            userId: owner.id,
            containerType: "acct-account"
        });
    });

    /**
     * The property the desktop app's outbox rests on (ADR 0042): a send that is retried because the
     * *answer* was lost — which is exactly what a flaky connection does — must not send twice.
     *
     * `plugin-sdk-server` has said in a comment since Milestone 4 that it cannot retry a `POST`
     * because the platform ignores `Idempotency-Key`. It no longer does.
     */
    it("answers a repeated call from the memo instead of calling the service twice", async () => {
        const { accountId } = await makeAccount();
        await serviceToken();
        const key = `outbox-${Date.now()}-abcdefgh`;
        const send = () =>
            app.server.inject({
                method: "POST",
                url: `/api/plugins/${pluginId}/rpc`,
                headers: { ...auth(owner.token), "idempotency-key": key },
                payload: { containerId: accountId, action: "send", payload: { to: "bob@note.test" } }
            });

        const first = await send();
        expect(first.statusCode).toBe(200);
        lastCall = undefined;
        callsByAction.clear();

        const second = await send();
        expect(second.statusCode).toBe(200);
        expect(second.json()).toEqual(first.json());
        // No **send** reached the service the second time, which is the whole claim.
        neverForwarded("send");
    });

    it("calls the service again when the key is different, because that is a different send", async () => {
        const { accountId } = await makeAccount();
        await serviceToken();
        const payload = { containerId: accountId, action: "send", payload: { to: "bob@note.test" } };

        await app.server.inject({
            method: "POST",
            url: `/api/plugins/${pluginId}/rpc`,
            headers: { ...auth(owner.token), "idempotency-key": `one-${Date.now()}-aaaaaaaa` },
            payload
        });
        lastCall = undefined;
        callsByAction.clear();
        await app.server.inject({
            method: "POST",
            url: `/api/plugins/${pluginId}/rpc`,
            headers: { ...auth(owner.token), "idempotency-key": `two-${Date.now()}-bbbbbbbb` },
            payload
        });
        expect(lastCall).toBeDefined();
    });

    /**
     * Security review 2026-12-14, M1: the platform sends these after a check of its own (a ticket,
     * the upstream-search switch), and a service answers them as though it was made. Not even the
     * owner may send one through the RPC route.
     */
    it("refuses the platform's own container.* actions, even from the owner", async () => {
        const { accountId } = await makeAccount();
        await serviceToken();
        for (const action of ["container.toText", "container.search", "container.mirror", "container.export"]) {
            // Not `neverForwarded(action)`: the indexer sends its own `container.toText` for the
            // account just made, and may do so right now. Only this request carries the marker.
            const marker = `refused-${action}-${uuidv7()}`;
            const refused = await app.server.inject({
                method: "POST",
                url: `/api/plugins/${pluginId}/rpc`,
                headers: auth(owner.token),
                payload: { containerId: accountId, action, payload: { query: marker } }
            });
            expect(refused.statusCode).toBe(403);
            neverReached(marker);
        }
    });

    it("refuses somebody who cannot see the container, without calling the service", async () => {
        const { accountId } = await makeAccount();
        await serviceToken();
        lastCall = undefined;
        callsByAction.clear();

        const refused = await app.server.inject({
            method: "POST",
            url: `/api/plugins/${pluginId}/rpc`,
            headers: auth(stranger.token),
            payload: { containerId: accountId, action: "send" }
        });
        expect(refused.statusCode).toBe(404);
        neverForwarded("send");
    });

    it("costs what the manifest says it costs, not what the caller asks for", async () => {
        const { accountId } = await makeAccount();
        await serviceToken();
        await app.server.inject({
            method: "PUT",
            url: `/api/containers/${accountId}/acl`,
            headers: auth(owner.token),
            payload: { grants: [{ subjectType: "user", subjectId: stranger.id, level: "view" }] }
        });
        lastCall = undefined;
        callsByAction.clear();

        // `send` is declared `edit`. Asking for a cheaper check does not make it a cheaper action:
        // the platform is the only thing between a reader and the plugin's own service token.
        const downgraded = await app.server.inject({
            method: "POST",
            url: `/api/plugins/${pluginId}/rpc`,
            headers: auth(stranger.token),
            payload: { containerId: accountId, action: "send", permission: "view" }
        });
        expect(downgraded.statusCode).toBe(403);
        neverForwarded("send");

        // An action the manifest declares as `view` is what a reader may actually do.
        const allowed = await app.server.inject({
            method: "POST",
            url: `/api/plugins/${pluginId}/rpc`,
            headers: auth(stranger.token),
            payload: { containerId: accountId, action: "folder.refresh", permission: "view" }
        });
        expect(allowed.statusCode).toBe(200);
        expect(forwarded("folder.refresh")?.body).toMatchObject({ action: "folder.refresh" });

        // An action nobody declared is not assumed to be cheap.
        lastCall = undefined;
        callsByAction.clear();
        const undeclared = await app.server.inject({
            method: "POST",
            url: `/api/plugins/${pluginId}/rpc`,
            headers: auth(stranger.token),
            payload: { containerId: accountId, action: "somethingElse", permission: "view" }
        });
        expect(undeclared.statusCode).toBe(403);
        neverForwarded("somethingElse");

        // A call that says nothing about what it costs is charged the declaration, not `edit`. This
        // is the shape of every frontend call in the repo — no plugin passes `permission` — and while
        // the field defaulted to `edit` in the schema, that default quietly outranked every `view` a
        // manifest declared. A wiki shared read-only could not fetch the page somebody opened.
        lastCall = undefined;
        callsByAction.clear();
        const silent = await app.server.inject({
            method: "POST",
            url: `/api/plugins/${pluginId}/rpc`,
            headers: auth(stranger.token),
            payload: { containerId: accountId, action: "folder.refresh" }
        });
        expect(silent.statusCode).toBe(200);
        expect(forwarded("folder.refresh")?.body).toMatchObject({ action: "folder.refresh" });

        // Saying nothing about an action nobody declared is still `edit`, which is the half of that
        // default worth keeping.
        lastCall = undefined;
        callsByAction.clear();
        const silentUndeclared = await app.server.inject({
            method: "POST",
            url: `/api/plugins/${pluginId}/rpc`,
            headers: auth(stranger.token),
            payload: { containerId: accountId, action: "somethingElse" }
        });
        expect(silentUndeclared.statusCode).toBe(403);
        neverForwarded("somethingElse");

        // And a caller may still ask for a *stricter* check than the manifest declares.
        const stricter = await app.server.inject({
            method: "POST",
            url: `/api/plugins/${pluginId}/rpc`,
            headers: auth(stranger.token),
            payload: { containerId: accountId, action: "folder.refresh", permission: "admin" }
        });
        expect(stricter.statusCode).toBe(403);

        await app.server.inject({
            method: "PUT",
            url: `/api/containers/${accountId}/acl`,
            headers: auth(owner.token),
            payload: { grants: [] }
        });
    });

    it("reports a service that refuses as a failure of that service", async () => {
        const { accountId } = await makeAccount();
        await serviceToken();
        backendFails = true;
        try {
            const failed = await app.server.inject({
                method: "POST",
                url: `/api/plugins/${pluginId}/rpc`,
                headers: auth(owner.token),
                payload: { containerId: accountId, action: "send" }
            });
            expect(failed.statusCode).toBe(500);
        } finally {
            backendFails = false;
        }
    });
});

/**
 * Asking a mirror what it has not fetched (ADR 0062).
 *
 * The platform's index answers "what is in this instance", which for a mirror is a bounded subset by
 * design. These two doors are how the rest is reached, and everything worth proving here is about the
 * platform being the thing between a browser and somebody else's server: it checks the permission, it
 * holds the bounds, and it never looks inside the locator.
 */
describe("searching what a mirror has not fetched", () => {
    const hit = (id: string, title: string) => ({ id, title, snippet: `<mark>${title}</mark>` });

    it("forwards the query, and answers with what the service found", async () => {
        const { accountId } = await makeAccount();
        await serviceToken();
        backendAnswers.set("container.search", { hits: [hit("uid-1", "Invoice"), hit("uid-2", "Invoice again")] });

        const response = await app.server.inject({
            method: "POST",
            url: `/api/containers/${accountId}/search`,
            headers: auth(owner.token),
            payload: { q: "invoice", limit: 10 }
        });

        expect(response.statusCode).toBe(200);
        expect(response.json().hits.map((row: { id: string }) => row.id)).toEqual(["uid-1", "uid-2"]);
        // The envelope names the user, the container and its type — a service reads at the *user's*
        // authority, never its own.
        expect(forwarded("container.search")?.body).toMatchObject({
            containerId: accountId,
            containerType: "acct-account",
            userId: owner.id,
            action: "container.search",
            permission: "view",
            payload: { q: "invoice", limit: 10 }
        });
    });

    it("hands the locator back untouched, and never reads it", async () => {
        const { accountId } = await makeAccount();
        await serviceToken();
        // Deliberately not id-shaped and deliberately nested: the platform's only job is to carry it.
        const locator = { mailbox: "INBOX/2024", uid: 8817, weird: { nested: [1, "two", null] } };
        backendAnswers.set("container.search", { hits: [{ ...hit("uid-9", "Old mail"), locator }] });

        const found = await app.server.inject({
            method: "POST",
            url: `/api/containers/${accountId}/search`,
            headers: auth(owner.token),
            payload: { q: "old" }
        });
        expect(found.json().hits[0].locator).toEqual(locator);

        backendAnswers.set("container.mirror", { containerId: accountId });
        const mirrored = await app.server.inject({
            method: "POST",
            url: `/api/containers/${accountId}/mirror`,
            headers: auth(owner.token),
            payload: { locator, upstreamId: "uid-9" }
        });
        expect(mirrored.statusCode).toBe(200);
        expect(mirrored.json()).toEqual({ containerId: accountId });
        expect(forwarded("container.mirror")?.body).toMatchObject({
            action: "container.mirror",
            permission: "edit",
            payload: { locator, upstreamId: "uid-9" }
        });
    });

    it("drops a row that is not a hit rather than failing the whole answer", async () => {
        const { accountId } = await makeAccount();
        await serviceToken();
        backendAnswers.set("container.search", {
            // Nine good rows and one with no title. A mirror that returns rubbish in the middle of a
            // page should show the rest of the page.
            hits: [hit("a", "First"), { id: "b" }, hit("c", "Third")]
        });

        const response = await app.server.inject({
            method: "POST",
            url: `/api/containers/${accountId}/search`,
            headers: auth(owner.token),
            payload: { q: "anything" }
        });
        expect(response.json().hits.map((row: { id: string }) => row.id)).toEqual(["a", "c"]);
    });

    it("trims a service that answers with more than the platform will carry, and says so", async () => {
        const { accountId } = await makeAccount();
        await serviceToken();
        backendAnswers.set("container.search", {
            hits: Array.from({ length: 80 }, (_, index) => hit(`uid-${index}`, `Mail ${index}`))
        });

        const response = await app.server.inject({
            method: "POST",
            url: `/api/containers/${accountId}/search`,
            headers: auth(owner.token),
            payload: { q: "mail", limit: 5 }
        });
        expect(response.json().hits).toHaveLength(50);
        // A reader shown fifty of eighty must not be told that eighty is fifty.
        expect(response.json().truncated).toBe(true);
    });

    it("refuses a container the caller cannot see", async () => {
        const { accountId } = await makeAccount();
        await serviceToken();
        lastCall = undefined;
        callsByAction.clear();

        const response = await app.server.inject({
            method: "POST",
            url: `/api/containers/${accountId}/search`,
            headers: auth(stranger.token),
            payload: { q: "invoice" }
        });
        expect(response.statusCode).toBe(404);
        neverForwarded("container.search");
    });

    /**
     * The asymmetry that makes these two operations rather than one.
     *
     * Searching reads; mirroring writes into somebody's mailbox subtree. A person who may read a
     * mailbox but not change it may not cause a mail to be filed in it — so a viewer can search and
     * cannot mirror, and the platform is what says so.
     */
    it("lets a viewer search and refuses to let one mirror", async () => {
        const { accountId } = await makeAccount();
        await serviceToken();
        await app.server.inject({
            method: "PUT",
            url: `/api/containers/${accountId}/acl`,
            headers: auth(owner.token),
            payload: { grants: [{ subjectType: "user", subjectId: stranger.id, level: "view" }] }
        });
        backendAnswers.set("container.search", { hits: [hit("uid-1", "Readable")] });

        const searched = await app.server.inject({
            method: "POST",
            url: `/api/containers/${accountId}/search`,
            headers: auth(stranger.token),
            payload: { q: "readable" }
        });
        expect(searched.statusCode).toBe(200);

        lastCall = undefined;
        callsByAction.clear();
        const mirrored = await app.server.inject({
            method: "POST",
            url: `/api/containers/${accountId}/mirror`,
            headers: auth(stranger.token),
            payload: { locator: { uid: 1 } }
        });
        expect(mirrored.statusCode).toBe(403);
        neverForwarded("container.mirror");
    });

    it("says there is nothing to ask for a type the platform owns outright", async () => {
        const roots = await app.server.inject({
            method: "GET",
            url: "/api/containers/roots",
            headers: auth(owner.token)
        });
        const rootId = roots.json()[0].id as string;

        // A directory has no upstream. "Nothing to ask" and "asked and found nothing" must not look
        // the same, or a plugin cannot tell whether to offer the door at all.
        const response = await app.server.inject({
            method: "POST",
            url: `/api/containers/${rootId}/search`,
            headers: auth(owner.token),
            payload: { q: "anything" }
        });
        expect(response.statusCode).toBe(400);
    });

    it("reports a mirror that answers with nothing as gone rather than as a container", async () => {
        const { accountId } = await makeAccount();
        await serviceToken();
        // Deleted upstream between the search and the click, which is the case this exists for.
        backendAnswers.set("container.mirror", {});

        const response = await app.server.inject({
            method: "POST",
            url: `/api/containers/${accountId}/mirror`,
            headers: auth(owner.token),
            payload: { locator: { uid: 404 } }
        });
        expect(response.statusCode).toBe(404);
    });
});
