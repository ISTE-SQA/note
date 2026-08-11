import { sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import { loadConfig, type Config } from "../src/config.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { identities, invites, sessions, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";

/**
 * The auth flow against a real Postgres. It is an integration test on purpose: refresh-token rotation
 * and reuse detection are database behaviour, and a mock would only prove that the mock works.
 *
 * Rows are namespaced by `emailPrefix` and deleted afterwards, so the suite can run against the same
 * development database a human is using without eating their account.
 */
const emailPrefix = `test-${Date.now()}`;
const password = "test-password-not-secret";

let config: Config;
let app: App;
let db: Database;
let close: () => Promise<void>;
let adminId: string;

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

    adminId = uuidv7();
    await db.insert(users).values({
        id: adminId,
        email: `${emailPrefix}-admin@example.test`,
        displayName: "Test Admin",
        role: "admin",
        passwordHash: await hashPassword(password)
    });
    await db.insert(identities).values({ id: uuidv7(), userId: adminId, provider: "local", subject: adminId });
});

afterAll(async () => {
    if (db) {
        await db
            .delete(sessions)
            .where(sql`${sessions.userId} in (select id from "user" where email like ${`${emailPrefix}%`})`);
        await db.delete(invites).where(sql`${invites.email} like ${`${emailPrefix}%`}`);
        await db
            .delete(identities)
            .where(sql`${identities.userId} in (select id from "user" where email like ${`${emailPrefix}%`})`);
        await db.delete(users).where(sql`${users.email} like ${`${emailPrefix}%`}`);
    }
    await app?.close();
    await close?.();
});

function cookieFrom(response: { cookies: Array<{ name: string; value: string }> }): string | undefined {
    return response.cookies.find((cookie) => cookie.name === "note_refresh")?.value;
}

async function login(email = `${emailPrefix}-admin@example.test`, pass = password) {
    return app.server.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { email, password: pass }
    });
}

describe("login", () => {
    it("issues an access token and an httpOnly refresh cookie", async () => {
        const response = await login();
        expect(response.statusCode).toBe(200);

        const body = response.json();
        expect(body.accessToken).toBeTypeOf("string");
        expect(body.user.email).toBe(`${emailPrefix}-admin@example.test`);
        // The password hash must never reach a response, not even as an unused field.
        expect(JSON.stringify(body)).not.toContain("argon2");

        const cookie = response.cookies.find((c) => c.name === "note_refresh");
        expect(cookie?.httpOnly).toBe(true);
        expect(cookie?.sameSite?.toLowerCase()).toBe("strict");
        expect(cookie?.path).toBe("/api/auth");
    });

    it("is case-insensitive in the email", async () => {
        const response = await login(`${emailPrefix}-ADMIN@EXAMPLE.TEST`);
        expect(response.statusCode).toBe(200);
    });

    it("rejects a wrong password without revealing whether the account exists", async () => {
        const wrongPassword = await login(`${emailPrefix}-admin@example.test`, "wrong");
        const noSuchUser = await login(`${emailPrefix}-nobody@example.test`, "wrong");
        expect(wrongPassword.statusCode).toBe(401);
        expect(noSuchUser.statusCode).toBe(401);
        expect(noSuchUser.json()).toEqual(wrongPassword.json());
    });
});

describe("the current user", () => {
    it("is returned for a valid bearer token and refused otherwise", async () => {
        const { accessToken } = (await login()).json();

        const ok = await app.server.inject({
            method: "GET",
            url: "/api/auth/me",
            headers: { authorization: `Bearer ${accessToken}` }
        });
        expect(ok.statusCode).toBe(200);
        expect(ok.json().role).toBe("admin");

        const anonymous = await app.server.inject({ method: "GET", url: "/api/auth/me" });
        expect(anonymous.statusCode).toBe(401);
        expect(anonymous.json().error.code).toBe("unauthorized");

        const garbage = await app.server.inject({
            method: "GET",
            url: "/api/auth/me",
            headers: { authorization: "Bearer not-a-real-token" }
        });
        expect(garbage.statusCode).toBe(401);
    });
});

describe("refresh rotation", () => {
    it("rotates the cookie and invalidates the presented token", async () => {
        const first = cookieFrom(await login())!;

        const rotated = await app.server.inject({
            method: "POST",
            url: "/api/auth/refresh",
            cookies: { note_refresh: first }
        });
        expect(rotated.statusCode).toBe(200);
        const second = cookieFrom(rotated)!;
        expect(second).not.toBe(first);
    });

    it("revokes the whole family when a used token is presented again", async () => {
        const first = cookieFrom(await login())!;
        const second = cookieFrom(
            await app.server.inject({ method: "POST", url: "/api/auth/refresh", cookies: { note_refresh: first } })
        )!;

        // The captured, already-rotated token: this is what a thief would hold.
        const reuse = await app.server.inject({
            method: "POST",
            url: "/api/auth/refresh",
            cookies: { note_refresh: first }
        });
        expect(reuse.statusCode).toBe(401);

        // ...and the legitimate holder is logged out too, which is the point.
        const victim = await app.server.inject({
            method: "POST",
            url: "/api/auth/refresh",
            cookies: { note_refresh: second }
        });
        expect(victim.statusCode).toBe(401);
    });

    it("refuses a refresh with no cookie at all", async () => {
        const response = await app.server.inject({ method: "POST", url: "/api/auth/refresh" });
        expect(response.statusCode).toBe(401);
    });
});

describe("logout", () => {
    it("clears the cookie and kills the session", async () => {
        const cookie = cookieFrom(await login())!;

        const response = await app.server.inject({
            method: "POST",
            url: "/api/auth/logout",
            cookies: { note_refresh: cookie }
        });
        expect(response.statusCode).toBe(204);

        const afterwards = await app.server.inject({
            method: "POST",
            url: "/api/auth/refresh",
            cookies: { note_refresh: cookie }
        });
        expect(afterwards.statusCode).toBe(401);
    });
});

describe("invitations", () => {
    it("is the only way to create an account, and only an admin may issue one", async () => {
        const { accessToken } = (await login()).json();
        const email = `${emailPrefix}-invitee@example.test`;

        const created = await app.server.inject({
            method: "POST",
            url: "/api/auth/invites",
            headers: { authorization: `Bearer ${accessToken}` },
            payload: { email, role: "member", ttlHours: 24 }
        });
        expect(created.statusCode).toBe(201);
        const token = created.json().token as string;
        expect(token).toBeTypeOf("string");

        const redeemed = await app.server.inject({
            method: "POST",
            url: "/api/auth/invites/redeem",
            payload: { token, displayName: "Invited Person", password: "another-long-password" }
        });
        expect(redeemed.statusCode).toBe(200);
        expect(redeemed.json().user.email).toBe(email);
        expect(redeemed.json().user.role).toBe("member");

        // Single use.
        const again = await app.server.inject({
            method: "POST",
            url: "/api/auth/invites/redeem",
            payload: { token, displayName: "Impostor", password: "another-long-password" }
        });
        expect(again.statusCode).toBe(409);

        // The invited member is not an administrator, so it cannot invite anyone itself.
        const memberToken = redeemed.json().accessToken as string;
        const escalation = await app.server.inject({
            method: "POST",
            url: "/api/auth/invites",
            headers: { authorization: `Bearer ${memberToken}` },
            payload: { email: `${emailPrefix}-escalated@example.test` }
        });
        expect(escalation.statusCode).toBe(403);
    });

    it("rejects an unknown token", async () => {
        const response = await app.server.inject({
            method: "POST",
            url: "/api/auth/invites/redeem",
            payload: { token: "a".repeat(43), displayName: "Nobody", password: "another-long-password" }
        });
        expect(response.statusCode).toBe(404);
    });

    it("validates the request body", async () => {
        const response = await app.server.inject({
            method: "POST",
            url: "/api/auth/invites/redeem",
            payload: { token: "a".repeat(43), displayName: "Nobody", password: "short" }
        });
        expect(response.statusCode).toBe(400);
        expect(response.json().error.code).toBe("bad_request");
    });
});

describe("health", () => {
    it("reports liveness and readiness", async () => {
        const live = await app.server.inject({ method: "GET", url: "/api/health" });
        expect(live.json().status).toBe("ok");

        const ready = await app.server.inject({ method: "GET", url: "/api/health/ready" });
        expect(ready.json().status).toBe("ready");
    });

    it("returns the standard error shape for an unknown route", async () => {
        const response = await app.server.inject({ method: "GET", url: "/api/nope" });
        expect(response.statusCode).toBe(404);
        expect(response.json().error.code).toBe("not_found");
    });
});
