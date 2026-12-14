import { pushMessageSchema } from "@note/protocol";
import { eq, sql } from "drizzle-orm";
import { generateKeyPairSync } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import { loadConfig, type Config } from "../src/config.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { refreshCookieName } from "../src/auth/plugin.js";
import { identities, pushDevices, pushKeys, sessions, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";
import { open, type Envelope } from "../src/push/envelope.js";
import { PUSH_GRACE_MS } from "../src/push/service.js";

/**
 * Pushed notifications (ADR 0211), against a Google that lives on loopback.
 *
 * The claim worth proving is the one the design rests on: **what reaches Google is ciphertext**, and
 * the key a device was handed opens it. So the fake FCM endpoint records exactly what it was sent,
 * and the assertions are about those bytes rather than about what the service meant to send.
 */
const prefix = `push-${Date.now()}`;
const password = "test-password-not-secret";

let config: Config;
let app: App;
let db: Database;
let close: () => Promise<void>;
let google: Server;
let googleUrl = "";

interface Sent {
    token: string;
    data: Record<string, string>;
    priority: string;
    authorization: string | undefined;
}
let sent: Sent[] = [];
let tokenExchanges = 0;
/** Tokens the fake answers `UNREGISTERED` for, as Google does for an uninstalled app. */
const dead = new Set<string>();

const alice = { id: uuidv7(), email: `${prefix}-alice@example.test`, token: "" };
const bob = { id: uuidv7(), email: `${prefix}-bob@example.test`, token: "" };
const auth = (token: string) => ({ authorization: `Bearer ${token}` });

async function body(request: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
        chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks).toString("utf8");
}

async function createUser(user: { id: string; email: string }): Promise<void> {
    await db.insert(users).values({
        id: user.id,
        email: user.email,
        displayName: user.email,
        role: "member",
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

async function register(token: string, fcmToken: string, label = "Pixel 7") {
    const response = await app.server.inject({
        method: "POST",
        url: "/api/push/devices",
        headers: auth(token),
        payload: { platform: "android", token: fcmToken, label }
    });
    expect(response.statusCode).toBe(200);
    return response.json() as {
        device: { id: string; label: string };
        key: { id: string; secret: string };
        delivering: boolean;
    };
}

/** The pushes are fire-and-forget; this waits for the fake to have heard `count` of them. */
async function heard(count: number): Promise<Sent[]> {
    const deadline = Date.now() + 5000;
    while (sent.length < count && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return sent;
}

beforeAll(async () => {
    google = createServer((request, response) => {
        void (async () => {
            const text = await body(request);
            if (request.url === "/token") {
                tokenExchanges += 1;
                const form = new URLSearchParams(text);
                expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
                expect(form.get("assertion")?.split(".")).toHaveLength(3);
                response.writeHead(200, { "content-type": "application/json" });
                return response.end(JSON.stringify({ access_token: "ya29.fake", expires_in: 3600 }));
            }
            if (request.url === "/v1/projects/note-test/messages:send") {
                const { message } = JSON.parse(text) as {
                    message: { token: string; data: Record<string, string>; android: { priority: string } };
                };
                if (dead.has(message.token)) {
                    response.writeHead(404, { "content-type": "application/json" });
                    return response.end(JSON.stringify({ error: { status: "NOT_FOUND", message: "UNREGISTERED" } }));
                }
                sent.push({
                    token: message.token,
                    data: message.data,
                    priority: message.android.priority,
                    authorization: request.headers.authorization
                });
                response.writeHead(200, { "content-type": "application/json" });
                return response.end(JSON.stringify({ name: "projects/note-test/messages/1" }));
            }
            response.writeHead(404);
            response.end();
        })();
    });
    await new Promise<void>((resolve) => google.listen(0, "127.0.0.1", resolve));
    googleUrl = `http://127.0.0.1:${(google.address() as AddressInfo).port}`;

    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    config = loadConfig({
        ...process.env,
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        AUTH_SECRET: "test-secret-that-is-long-enough-for-the-checks",
        REDIS_URL: "redis://127.0.0.1:6399",
        DATABASE_URL: process.env.DATABASE_URL ?? "postgres://note:note@127.0.0.1:5432/note",
        PLUGIN_BOOTSTRAP_URLS: "",
        FCM_ENDPOINT: googleUrl,
        FCM_SERVICE_ACCOUNT: JSON.stringify({
            project_id: "note-test",
            client_email: "push@note-test.iam.gserviceaccount.com",
            private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
            token_uri: `${googleUrl}/token`
        })
    } as NodeJS.ProcessEnv);
    const owned = createDatabase(config);
    db = owned.db;
    close = owned.close;
    app = await buildApp(config, { db });
    await createUser(alice);
    await createUser(bob);
    alice.token = await login(alice);
    bob.token = await login(bob);
});

beforeEach(() => {
    sent = [];
});

afterAll(async () => {
    if (db) {
        const ids = sql`(select id from "user" where email like ${`${prefix}%`})`;
        await db.execute(sql`delete from push_device where user_id in ${ids}`);
        await db.execute(sql`delete from push_key where user_id in ${ids}`);
        await db.execute(sql`delete from notification where user_id in ${ids}`);
        await db.execute(sql`delete from container where owner_id in ${ids}`);
        await db.execute(sql`delete from session where user_id in ${ids}`);
        await db.execute(sql`delete from identity where user_id in ${ids}`);
        await db.execute(sql`delete from "user" where email like ${`${prefix}%`}`);
    }
    await app?.close();
    await close?.();
    await new Promise<void>((resolve) => google.close(() => resolve()));
});

describe("push devices", () => {
    it("registers a device, hands back the account's key, and says it is delivering", async () => {
        const first = await register(alice.token, `${prefix}-alice-phone`);
        expect(first.delivering).toBe(true);
        expect(Buffer.from(first.key.secret, "base64")).toHaveLength(32);

        // Every launch registers again: the same row, the same key.
        const again = await register(alice.token, `${prefix}-alice-phone`);
        expect(again.device.id).toBe(first.device.id);
        expect(again.key).toEqual(first.key);

        // A second device of the same account holds the same key — it is the account's.
        const tablet = await register(alice.token, `${prefix}-alice-tablet`, "Tablet");
        expect(tablet.key).toEqual(first.key);

        const listed = await app.server.inject({ method: "GET", url: "/api/push/devices", headers: auth(alice.token) });
        expect(
            listed
                .json()
                .devices.map((device: { label: string }) => device.label)
                .sort()
        ).toEqual(["Pixel 7", "Tablet"]);
    });

    it("keeps the key sealed at rest", async () => {
        const { key } = await register(alice.token, `${prefix}-alice-phone`);
        const [row] = await db
            .select()
            .from(pushKeys)
            .where(sql`${pushKeys.userId} = ${alice.id}`);
        expect(Buffer.from(row!.ciphertext).includes(Buffer.from(key.secret, "base64"))).toBe(false);
        expect(Buffer.from(row!.ciphertext).toString("utf8")).not.toContain(key.secret);
    });

    it("gives each account its own key, and moves a token that signs in as somebody else", async () => {
        const mine = await register(alice.token, `${prefix}-shared-phone`);
        const theirs = await register(bob.token, `${prefix}-shared-phone`);
        expect(theirs.key.secret).not.toBe(mine.key.secret);
        expect(theirs.device.id).toBe(mine.device.id);
        const alices = await app.server.inject({ method: "GET", url: "/api/push/devices", headers: auth(alice.token) });
        expect(alices.json().devices.map((device: { id: string }) => device.id)).not.toContain(mine.device.id);
    });

    it("refuses to delete somebody else's device", async () => {
        const { device } = await register(bob.token, `${prefix}-bob-phone`);
        const refused = await app.server.inject({
            method: "DELETE",
            url: `/api/push/devices/${device.id}`,
            headers: auth(alice.token)
        });
        expect(refused.statusCode).toBe(404);
        const removed = await app.server.inject({
            method: "DELETE",
            url: `/api/push/devices/${device.id}`,
            headers: auth(bob.token)
        });
        expect(removed.statusCode).toBe(204);
    });
});

describe("a notification, pushed", () => {
    it("reaches Google as ciphertext that only the device's key opens", async () => {
        const { key } = await register(alice.token, `${prefix}-alice-phone`);
        const notification = await app.server.notifications.emit({
            userId: alice.id,
            workflowId: uuidv7(),
            kind: "workflow.notify",
            containerId: null,
            title: "The overnight import failed",
            body: "Three mailboxes did not answer."
        });
        const pushes = (await heard(2)).filter((push) => push.token === `${prefix}-alice-phone`);
        expect(pushes).toHaveLength(1);
        const [push] = pushes;
        expect(push!.priority).toBe("HIGH");
        expect(push!.authorization).toBe("Bearer ya29.fake");

        // Nothing Google holds says what it was about.
        const wire = JSON.stringify(push!.data);
        expect(wire).not.toContain("overnight");
        expect(wire).not.toContain("mailboxes");
        expect(Object.keys(push!.data).sort()).toEqual(["c", "k", "n", "v"]);

        const opened = open(
            { id: key.id, secret: Buffer.from(key.secret, "base64") },
            push!.data as unknown as Envelope
        );
        const message = pushMessageSchema.parse(opened);
        expect(message).toMatchObject({
            type: "notification",
            id: notification!.id,
            title: "The overnight import failed",
            body: "Three mailboxes did not answer."
        });

        // And another account's key does not.
        const other = await register(bob.token, `${prefix}-bob-phone`);
        expect(
            open({ id: key.id, secret: Buffer.from(other.key.secret, "base64") }, push!.data as unknown as Envelope)
        ).toBeUndefined();
    });

    it("tells the device when the notification was read elsewhere, or the centre emptied", async () => {
        const { key } = await register(alice.token, `${prefix}-alice-phone`);
        const secret = { id: key.id, secret: Buffer.from(key.secret, "base64") };
        const notification = await app.server.notifications.emit({
            userId: alice.id,
            workflowId: uuidv7(),
            kind: "workflow.notify",
            containerId: null,
            title: "Read me"
        });
        await heard(2);
        sent = [];
        await app.server.notifications.markRead(alice.id, { ids: [notification!.id] });
        const [read] = (await heard(2)).filter((push) => push.token === `${prefix}-alice-phone`);
        expect(open(secret, read!.data as unknown as Envelope)).toMatchObject({
            type: "read",
            ids: [notification!.id]
        });

        sent = [];
        await app.server.notifications.clear(alice.id);
        const [cleared] = (await heard(2)).filter((push) => push.token === `${prefix}-alice-phone`);
        expect(open(secret, cleared!.data as unknown as Envelope)).toEqual({ type: "cleared" });
    });

    /**
     * The laptop marks a message read the moment its room is in front; the phone used to ring anyway,
     * because its push went in the same tick as the notification and the "read" push only took it back
     * afterwards. Held for `PUSH_GRACE_MS` and asked again, it is never sent.
     */
    it("does not ring a phone for a notification read elsewhere within the grace", async () => {
        const { key } = await register(alice.token, `${prefix}-alice-phone`);
        const secret = { id: key.id, secret: Buffer.from(key.secret, "base64") };
        const notification = await app.server.notifications.emit({
            userId: alice.id,
            workflowId: uuidv7(),
            kind: "workflow.notify",
            containerId: null,
            title: "Seen on the laptop"
        });
        await app.server.notifications.markRead(alice.id, { ids: [notification!.id] });
        await new Promise((resolve) => setTimeout(resolve, PUSH_GRACE_MS + 1000));

        const told = sent
            .filter((push) => push.token === `${prefix}-alice-phone`)
            .map((push) => open(secret, push.data as unknown as Envelope) as { type: string });
        expect(told.map((message) => message.type)).toEqual(["read"]);
    });

    it("forgets a device Google says is gone", async () => {
        const { device } = await register(alice.token, `${prefix}-alice-uninstalled`);
        dead.add(`${prefix}-alice-uninstalled`);
        await app.server.push.send(alice.id, { type: "cleared" });
        const listed = await app.server.inject({ method: "GET", url: "/api/push/devices", headers: auth(alice.token) });
        expect(listed.json().devices.map((row: { id: string }) => row.id)).not.toContain(device.id);
    });

    it("exchanges the service account for a token once, not once per push", () => {
        expect(tokenExchanges).toBe(1);
    });
});

/**
 * Security review 2026-12-14, M8 and L8's push half: a registration used to outlive the session it was
 * made on, so a phone signed out, revoked or handed on went on being sent every notification sealed
 * with a key it still held. It now lives exactly as long as its session family.
 */
describe("a registration ends with its session", () => {
    interface Signed {
        token: string;
        cookie: string;
        familyId: string;
    }

    async function signIn(user: { email: string }): Promise<Signed> {
        const response = await app.server.inject({
            method: "POST",
            url: "/api/auth/login",
            payload: { email: user.email, password }
        });
        expect(response.statusCode).toBe(200);
        const token = response.json().accessToken as string;
        const cookie = response.cookies.find((c) => c.name === refreshCookieName)!.value;
        const claims = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")) as { fam: string };
        return { token, cookie, familyId: claims.fam };
    }

    /** A fresh account per case, so no case leans on what another did to a session. */
    async function person(name: string): Promise<{ id: string; email: string }> {
        const user = { id: uuidv7(), email: `${prefix}-${name}-${uuidv7()}@example.test` };
        await createUser(user);
        return user;
    }

    /** Which of these FCM tokens a push to the account reaches. Awaited: no waiting on the fake. */
    async function reached(userId: string, tokens: string[]): Promise<string[]> {
        sent = [];
        await app.server.push.send(userId, { type: "cleared" });
        return sent.map((push) => push.token).filter((token) => tokens.includes(token));
    }

    async function deviceIds(userId: string): Promise<string[]> {
        const rows = await db.select().from(pushDevices).where(eq(pushDevices.userId, userId));
        return rows.map((row) => row.id);
    }

    it("is deleted by a sign-out, and the account's other devices stay", async () => {
        const carol = await person("carol");
        const phone = await signIn(carol);
        const laptop = await signIn(carol);
        const onPhone = await register(phone.token, `${prefix}-carol-phone`);
        const onTablet = await register(laptop.token, `${prefix}-carol-tablet`);
        expect(await reached(carol.id, [`${prefix}-carol-phone`, `${prefix}-carol-tablet`])).toHaveLength(2);

        const out = await app.server.inject({
            method: "POST",
            url: "/api/auth/logout",
            cookies: { [refreshCookieName]: phone.cookie }
        });
        expect(out.statusCode).toBe(204);

        expect(await deviceIds(carol.id)).toEqual([onTablet.device.id]);
        expect(await deviceIds(carol.id)).not.toContain(onPhone.device.id);
        expect(await reached(carol.id, [`${prefix}-carol-phone`, `${prefix}-carol-tablet`])).toEqual([
            `${prefix}-carol-tablet`
        ]);
    });

    it("is deleted when its session is revoked from another device", async () => {
        const dave = await person("dave");
        const lost = await signIn(dave);
        const laptop = await signIn(dave);
        await register(lost.token, `${prefix}-dave-lost`);
        const revoked = await app.server.inject({
            method: "DELETE",
            url: `/api/auth/sessions/${lost.familyId}`,
            headers: auth(laptop.token)
        });
        expect(revoked.statusCode).toBe(204);
        expect(await deviceIds(dave.id)).toEqual([]);
        expect(await reached(dave.id, [`${prefix}-dave-lost`])).toEqual([]);
    });

    it("is deleted when the others are signed out or the password changes, except this device's", async () => {
        const erin = await person("erin");
        const here = await signIn(erin);
        const other = await signIn(erin);
        const mine = await register(here.token, `${prefix}-erin-here`);
        await register(other.token, `${prefix}-erin-other`);
        const out = await app.server.inject({
            method: "POST",
            url: "/api/auth/sessions/revoke-others",
            headers: auth(here.token)
        });
        expect(out.statusCode).toBe(200);
        expect(await deviceIds(erin.id)).toEqual([mine.device.id]);

        const again = await signIn(erin);
        await register(again.token, `${prefix}-erin-other`);
        await app.server.authService.changePassword(erin.id, here.familyId, password, `${password}-new`);
        expect(await deviceIds(erin.id)).toEqual([mine.device.id]);
    });

    it("is never pushed to once its family is no longer live, however that happened", async () => {
        const frank = await person("frank");
        const phone = await signIn(frank);
        await register(phone.token, `${prefix}-frank-phone`);
        // Expired, or revoked by something that is not `AuthService` (the command-line reset).
        await db
            .update(sessions)
            .set({ expiresAt: new Date(Date.now() - 1000) })
            .where(eq(sessions.familyId, phone.familyId));
        expect(await reached(frank.id, [`${prefix}-frank-phone`])).toEqual([]);
    });

    it("pushes nothing to a disabled account, and disabling deletes its devices", async () => {
        const grace = await person("grace");
        const phone = await signIn(grace);
        await register(phone.token, `${prefix}-grace-phone`);
        // Disabled without the sessions going (a write that is not `updateAccount`): nothing is sent.
        await db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, grace.id));
        expect(await reached(grace.id, [`${prefix}-grace-phone`])).toEqual([]);

        await db.update(users).set({ disabledAt: null }).where(eq(users.id, grace.id));
        expect(await reached(grace.id, [`${prefix}-grace-phone`])).toEqual([`${prefix}-grace-phone`]);
        await app.server.authService.updateAccount(alice.id, grace.id, { disabled: true });
        expect(await deviceIds(grace.id)).toEqual([]);
    });

    it("binds a registration from before the family existed at its next registration, or deletes it", async () => {
        const heidi = await person("heidi");
        const phone = await signIn(heidi);
        const laptop = await signIn(heidi);
        // A row from before migration 0017: delivered, as it was.
        const legacy = uuidv7();
        await db
            .insert(pushDevices)
            .values({ id: legacy, userId: heidi.id, platform: "android", token: `${prefix}-heidi-old` });
        expect(await reached(heidi.id, [`${prefix}-heidi-old`])).toEqual([`${prefix}-heidi-old`]);

        // The phone's next start registers it again, which binds it to that session.
        await register(phone.token, `${prefix}-heidi-old`);
        const [bound] = await db.select().from(pushDevices).where(eq(pushDevices.id, legacy));
        expect(bound!.familyId).toBe(phone.familyId);

        // One that is never registered again goes with the first family of its account to be revoked.
        await db
            .insert(pushDevices)
            .values({ id: uuidv7(), userId: heidi.id, platform: "android", token: `${prefix}-heidi-lost` });
        await app.server.inject({
            method: "DELETE",
            url: `/api/auth/sessions/${laptop.familyId}`,
            headers: auth(phone.token)
        });
        expect(await deviceIds(heidi.id)).toEqual([legacy]);
    });
});
