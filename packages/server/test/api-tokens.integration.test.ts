import { eq } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import { loadConfig, type Config } from "../src/config.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { apiTokens, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";

/**
 * Personal access tokens (ADR 0100), end to end through the real app.
 *
 * The properties worth proving are the ones a unit test of the service cannot see, because they are
 * properties of the *guard*: that a token is refused everywhere a session is expected, that it is
 * accepted only where a scope is named, and that revoking one takes effect on the request after.
 */
const prefix = `pat-${Date.now()}`;
const password = "test-password-not-secret";

let config: Config;
let app: App;
let db: Database;
let close: () => Promise<void>;
let adminId: string;
let memberId: string;
let adminToken: string;
let memberToken: string;

async function makeUser(role: "admin" | "member"): Promise<{ id: string; access: string }> {
    const id = uuidv7();
    const email = `${prefix}-${role}@note.test`;
    await db.insert(users).values({
        id,
        email,
        displayName: `${prefix} ${role}`,
        role,
        passwordHash: await hashPassword(password)
    });
    const response = await app.server.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { email, password }
    });
    expect(response.statusCode, response.body).toBe(200);
    return { id, access: response.json().accessToken };
}

beforeAll(async () => {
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
    const admin = await makeUser("admin");
    const member = await makeUser("member");
    adminId = admin.id;
    memberId = member.id;
    adminToken = admin.access;
    memberToken = member.access;
});

afterAll(async () => {
    await db.delete(apiTokens).where(eq(apiTokens.userId, adminId));
    await db.delete(apiTokens).where(eq(apiTokens.userId, memberId));
    await db.delete(users).where(eq(users.id, adminId));
    await db.delete(users).where(eq(users.id, memberId));
    await close();
});

async function mint(access: string, scopes: string[]): Promise<{ status: number; secret?: string; id?: string }> {
    const response = await app.server.inject({
        method: "POST",
        url: "/api/tokens",
        headers: { authorization: `Bearer ${access}` },
        payload: { name: "test token", scopes, expiresInDays: 7 }
    });
    if (response.statusCode !== 200) {
        return { status: response.statusCode };
    }
    const body = response.json();
    return { status: 200, secret: body.secret, id: body.token.id };
}

describe("personal access tokens", () => {
    it("is minted, listed and shown exactly once", async () => {
        const created = await mint(adminToken, ["releases:read"]);
        expect(created.status).toBe(200);
        expect(created.secret).toMatch(/^note_pat_/);

        const listed = await app.server.inject({
            method: "GET",
            url: "/api/tokens",
            headers: { authorization: `Bearer ${adminToken}` }
        });
        const row = listed.json().tokens.find((token: { id: string }) => token.id === created.id);
        expect(row).toMatchObject({ name: "test token", scopes: ["releases:read"], revokedAt: null });
        // The credential is not in the listing, and there is no route that would put it there.
        expect(JSON.stringify(listed.json())).not.toContain(created.secret);
    });

    it("refuses a scope the holder's role may not have", async () => {
        expect((await mint(memberToken, ["releases:write"])).status).toBe(403);
        // ...and the scope that needs nothing is still available to them.
        expect((await mint(memberToken, ["releases:read"])).status).toBe(200);
    });

    /**
     * The property the whole design rests on. A token is *not* a session: it must be refused by every
     * route that expects one, including the ones that merely say who you are.
     */
    it("is not a session", async () => {
        const created = await mint(adminToken, ["releases:read", "releases:write"]);
        // Routes with no path parameters, so a 401 is the guard refusing and not a schema doing it.
        for (const url of ["/api/auth/me", "/api/instance/settings", "/api/plugins", "/api/container-types"]) {
            const response = await app.server.inject({
                method: "GET",
                url,
                headers: { authorization: `Bearer ${created.secret}` }
            });
            expect(response.statusCode, `${url} accepted a personal access token`).toBe(401);
        }
    });

    it("reaches a scoped route, and only with the scope it names", async () => {
        const withWrite = await mint(adminToken, ["releases:write"]);
        const withoutWrite = await mint(adminToken, ["releases:read"]);
        const payload = {
            version: "0.0.1-test",
            platform: "linux-x64",
            nativeContract: 1,
            size: 4,
            fileName: "test.AppImage",
            contentType: "application/octet-stream",
            channelFile: "version: 0.0.1-test\npath: test.AppImage\n"
        };

        const allowed = await app.server.inject({
            method: "POST",
            url: "/api/desktop/releases",
            headers: { authorization: `Bearer ${withWrite.secret}` },
            payload
        });
        expect(allowed.statusCode, allowed.body).toBe(201);
        expect(allowed.json().ticket).toBeTruthy();

        const refused = await app.server.inject({
            method: "POST",
            url: "/api/desktop/releases",
            headers: { authorization: `Bearer ${withoutWrite.secret}` },
            payload
        });
        expect(refused.statusCode).toBe(403);
        expect(refused.json().error.message).toContain("releases:write");
    });

    it("stops working the moment it is revoked", async () => {
        const created = await mint(adminToken, ["releases:write"]);
        const ask = () =>
            app.server.inject({
                method: "POST",
                url: "/api/desktop/releases",
                headers: { authorization: `Bearer ${created.secret}` },
                payload: {
                    version: "0.0.2-test",
                    platform: "linux-x64",
                    nativeContract: 1,
                    size: 4,
                    fileName: "test.AppImage",
                    contentType: "application/octet-stream",
                    channelFile: "version: 0.0.2-test\npath: test.AppImage\n"
                }
            });

        expect((await ask()).statusCode).toBe(201);
        const revoked = await app.server.inject({
            method: "DELETE",
            url: `/api/tokens/${created.id}`,
            headers: { authorization: `Bearer ${adminToken}` }
        });
        expect(revoked.statusCode).toBe(204);
        // A stateless JWT would still be valid here, which is the whole reason there is a row.
        expect((await ask()).statusCode).toBe(401);
    });

    it("is refused once its holder is no longer an administrator", async () => {
        const created = await mint(adminToken, ["releases:write"]);
        await db.update(users).set({ role: "member" }).where(eq(users.id, adminId));
        try {
            const response = await app.server.inject({
                method: "POST",
                url: "/api/desktop/releases",
                headers: { authorization: `Bearer ${created.secret}` },
                payload: {
                    version: "0.0.3-test",
                    platform: "linux-x64",
                    nativeContract: 1,
                    size: 4,
                    fileName: "test.AppImage",
                    contentType: "application/octet-stream",
                    channelFile: "version: 0.0.3-test\npath: test.AppImage\n"
                }
            });
            // The credential is valid and the permission is gone: 403, not 401.
            expect(response.statusCode).toBe(403);
        } finally {
            await db.update(users).set({ role: "admin" }).where(eq(users.id, adminId));
        }
    });

    it("stops working while its holder's account is disabled, and works again after", async () => {
        // The role is re-read on every request; being switched off is the same kind of change, and
        // until the audit's M3 it was the one a token never noticed.
        const created = await mint(adminToken, ["releases:write"]);
        const publish = (version: string) =>
            app.server.inject({
                method: "POST",
                url: "/api/desktop/releases",
                headers: { authorization: `Bearer ${created.secret}` },
                payload: {
                    version,
                    platform: "linux-x64",
                    nativeContract: 1,
                    size: 4,
                    fileName: "test.AppImage",
                    contentType: "application/octet-stream",
                    channelFile: `version: ${version}\npath: test.AppImage\n`
                }
            });

        await db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, adminId));
        try {
            const refused = await publish("0.0.4-test");
            expect(refused.statusCode).toBe(401);
            expect(refused.json().error.message).toContain("disabled");
        } finally {
            await db.update(users).set({ disabledAt: null }).where(eq(users.id, adminId));
        }

        // Refused while it was off, not revoked: re-enabling the account brings its tokens with it.
        const allowed = await publish("0.0.5-test");
        expect(allowed.statusCode, allowed.body).toBe(201);
    });

    it("is revoked by a password change, along with the sessions", async () => {
        const created = await mint(adminToken, ["releases:write"]);
        const changed = await app.server.inject({
            method: "POST",
            url: "/api/auth/me/password",
            headers: { authorization: `Bearer ${adminToken}` },
            payload: { currentPassword: password, newPassword: `${password}-again` }
        });
        expect(changed.statusCode, changed.body).toBe(204);

        try {
            const response = await app.server.inject({
                method: "POST",
                url: "/api/desktop/releases",
                headers: { authorization: `Bearer ${created.secret}` },
                payload: {
                    version: "0.0.6-test",
                    platform: "linux-x64",
                    nativeContract: 1,
                    size: 4,
                    fileName: "test.AppImage",
                    contentType: "application/octet-stream",
                    channelFile: "version: 0.0.6-test\npath: test.AppImage\n"
                }
            });
            expect(response.statusCode).toBe(401);
            expect(response.json().error.message).toContain("revoked");
        } finally {
            // Put the fixture back, so what this test did stays inside it.
            await app.server.inject({
                method: "POST",
                url: "/api/auth/me/password",
                headers: { authorization: `Bearer ${adminToken}` },
                payload: { currentPassword: `${password}-again`, newPassword: password }
            });
        }
    });

    it("cannot be revoked by somebody else", async () => {
        const created = await mint(adminToken, ["releases:read"]);
        const response = await app.server.inject({
            method: "DELETE",
            url: `/api/tokens/${created.id}`,
            headers: { authorization: `Bearer ${memberToken}` }
        });
        expect(response.statusCode).toBe(404);
    });
});
