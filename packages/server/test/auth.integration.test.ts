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

    it("renames itself, and nothing else about itself", async () => {
        const { accessToken } = (await login()).json();
        const headers = { authorization: `Bearer ${accessToken}` };
        const before = (await app.server.inject({ method: "GET", url: "/api/auth/me", headers })).json();

        const renamed = await app.server.inject({
            method: "PATCH",
            url: "/api/auth/me",
            headers,
            payload: { displayName: "  Grace Hopper  ", email: "someone-else@example.test", role: "member" }
        });
        expect(renamed.statusCode).toBe(200);
        expect(renamed.json()).toMatchObject({ displayName: "Grace Hopper", email: before.email, role: "admin" });

        const read = (await app.server.inject({ method: "GET", url: "/api/auth/me", headers })).json();
        expect(read.displayName).toBe("Grace Hopper");

        const empty = await app.server.inject({
            method: "PATCH",
            url: "/api/auth/me",
            headers,
            payload: { displayName: "   " }
        });
        expect(empty.statusCode).toBe(400);

        const anonymous = await app.server.inject({
            method: "PATCH",
            url: "/api/auth/me",
            payload: { displayName: "Nobody" }
        });
        expect(anonymous.statusCode).toBe(401);

        await app.server.inject({
            method: "PATCH",
            url: "/api/auth/me",
            headers,
            payload: { displayName: before.displayName }
        });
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

    const refresh = (token: string) =>
        app.server.inject({ method: "POST", url: "/api/auth/refresh", cookies: { note_refresh: token } });

    it("revokes the whole family when a used token is presented again", async () => {
        const first = cookieFrom(await login())!;
        const second = cookieFrom(await refresh(first))!;
        // The legitimate holder has moved on: the successor has been presented.
        const third = cookieFrom(await refresh(second))!;

        // The captured, already-rotated token: this is what a thief would hold.
        const reuse = await refresh(first);
        expect(reuse.statusCode).toBe(401);

        // ...and the legitimate holder is logged out too, which is the point.
        const victim = await refresh(third);
        expect(victim.statusCode).toBe(401);
    });

    it("answers again when a rotation's answer was lost, and the session lives on", async () => {
        const first = cookieFrom(await login())!;
        // Rotated on the server; the answer never reached the phone, which still holds `first`.
        expect((await refresh(first)).statusCode).toBe(200);

        const again = await refresh(first);
        expect(again.statusCode).toBe(200);
        const kept = cookieFrom(again)!;
        expect(kept).not.toBe(first);

        // Lost a second time, and answered again: the phone is on a bad network, not a thief.
        const twice = await refresh(first);
        expect(twice.statusCode).toBe(200);
        const next = await refresh(cookieFrom(twice)!);
        expect(next.statusCode).toBe(200);
    });

    it("still revokes the family when the superseded successor turns up", async () => {
        const first = cookieFrom(await login())!;
        const victims = cookieFrom(await refresh(first))!;
        // A thief presents the rotated-away token before the victim has used its successor: answered,
        // and the victim's successor is revoked unused...
        const thief = await refresh(first);
        expect(thief.statusCode).toBe(200);

        // ...so the victim's next refresh is the reuse, and it ends the family for both.
        expect((await refresh(victims)).statusCode).toBe(401);
        expect((await refresh(cookieFrom(thief)!)).statusCode).toBe(401);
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

describe("administering accounts", () => {
    /** Invites, redeems, and hands back the new account's id, tokens and live refresh cookie. */
    async function inviteMember(local: string): Promise<{ id: string; email: string; token: string; refresh: string }> {
        const { accessToken } = (await login()).json();
        const email = `${emailPrefix}-${local}@example.test`;
        const created = await app.server.inject({
            method: "POST",
            url: "/api/auth/invites",
            headers: { authorization: `Bearer ${accessToken}` },
            payload: { email, role: "member", ttlHours: 24 }
        });
        expect(created.statusCode).toBe(201);
        const redeemed = await app.server.inject({
            method: "POST",
            url: "/api/auth/invites/redeem",
            payload: { token: created.json().token, displayName: local, password: "another-long-password" }
        });
        expect(redeemed.statusCode).toBe(200);
        const refresh = cookieFrom(redeemed);
        expect(refresh).toBeTypeOf("string");
        return { id: redeemed.json().user.id, email, token: redeemed.json().accessToken, refresh: refresh! };
    }

    it("disables an account, ends its sessions, and lets it back in again", async () => {
        const member = await inviteMember("disposable");
        const { accessToken } = (await login()).json();
        const asAdmin = { authorization: `Bearer ${accessToken}` };

        // The cookie works right up until the moment it is taken away, which is what makes the
        // check after the disable mean something.
        const before = await app.server.inject({
            method: "POST",
            url: "/api/auth/refresh",
            cookies: { note_refresh: member.refresh }
        });
        expect(before.statusCode).toBe(200);
        const rotated = cookieFrom(before)!;

        const disabled = await app.server.inject({
            method: "PATCH",
            url: `/api/auth/accounts/${member.id}`,
            headers: asAdmin,
            payload: { disabled: true }
        });
        expect(disabled.statusCode).toBe(200);
        expect(disabled.json().disabledAt).not.toBeNull();

        // The refresh chain is cut, so the account cannot renew what it is holding...
        const renewed = await app.server.inject({
            method: "POST",
            url: "/api/auth/refresh",
            cookies: { note_refresh: rotated }
        });
        expect(renewed.statusCode).toBe(401);
        // ...and cannot start a new one.
        const rejected = await app.server.inject({
            method: "POST",
            url: "/api/auth/login",
            payload: { email: member.email, password: "another-long-password" }
        });
        expect(rejected.statusCode).toBe(403);

        const restored = await app.server.inject({
            method: "PATCH",
            url: `/api/auth/accounts/${member.id}`,
            headers: asAdmin,
            payload: { disabled: false }
        });
        expect(restored.statusCode).toBe(200);
        expect(restored.json().disabledAt).toBeNull();
        const allowed = await app.server.inject({
            method: "POST",
            url: "/api/auth/login",
            payload: { email: member.email, password: "another-long-password" }
        });
        expect(allowed.statusCode).toBe(200);
    });

    /**
     * The half of "disabled" that used to be missing.
     *
     * A socket authenticates once, in its first frame, and then lives for as long as the tab is open.
     * Revoking the refresh family ends the account's *next* request and said nothing about the ones it
     * was already making, so sync, presence, notifications and the agent carried on over the open
     * connection — indefinitely, because the heartbeat keeps it alive. Disabling an account has to
     * reach the connections it already holds.
     */
    it("closes the sockets an account already holds when it is disabled", async () => {
        const member = await inviteMember("still-connected");
        const { accessToken } = (await login()).json();
        const asAdmin = { authorization: `Bearer ${accessToken}` };

        const closed: { code: number; reason: string }[] = [];
        const socket = {
            socket: {} as never,
            clientId: "test-client",
            displayName: "Still Connected",
            principal: { userId: member.id, role: "member" as const, familyId: "fam", expiresAt: Date.now() + 60_000 },
            subscriptions: new Set<string>(),
            send: () => {},
            sendRaw: () => {},
            sendBinary: () => {},
            close: (code: number, reason: string) => closed.push({ code, reason })
        };
        app.connections.add(socket);

        try {
            const disabled = await app.server.inject({
                method: "PATCH",
                url: `/api/auth/accounts/${member.id}`,
                headers: asAdmin,
                payload: { disabled: true }
            });
            expect(disabled.statusCode).toBe(200);
            expect(closed).toHaveLength(1);
            expect(closed[0]!.reason).toMatch(/disabled/i);
        } finally {
            app.connections.remove(socket);
        }
    });

    it("changes a role and ends the sessions carrying the old one", async () => {
        const member = await inviteMember("promotable");
        const { accessToken } = (await login()).json();

        const promoted = await app.server.inject({
            method: "PATCH",
            url: `/api/auth/accounts/${member.id}`,
            headers: { authorization: `Bearer ${accessToken}` },
            payload: { role: "admin" }
        });
        expect(promoted.statusCode).toBe(200);
        expect(promoted.json().role).toBe("admin");

        // The role travels inside the access token, so a session minted before the change would keep
        // the old one until it lapsed. Ending the chain makes the next request re-authenticate.
        const stale = await app.server.inject({
            method: "POST",
            url: "/api/auth/refresh",
            cookies: { note_refresh: member.refresh }
        });
        expect(stale.statusCode).toBe(401);
    });

    it("refuses an administrator acting on their own account", async () => {
        const { accessToken } = (await login()).json();
        for (const payload of [{ role: "member" }, { disabled: true }]) {
            const response = await app.server.inject({
                method: "PATCH",
                url: `/api/auth/accounts/${adminId}`,
                headers: { authorization: `Bearer ${accessToken}` },
                payload
            });
            expect(response.statusCode).toBe(403);
        }
    });

    it("is closed to members", async () => {
        const member = await inviteMember("nosy");
        for (const request of [
            { method: "GET" as const, url: "/api/auth/accounts" },
            { method: "PATCH" as const, url: `/api/auth/accounts/${adminId}` }
        ]) {
            const response = await app.server.inject({
                ...request,
                headers: { authorization: `Bearer ${member.token}` },
                ...(request.method === "PATCH" && { payload: { role: "member" } })
            });
            expect(response.statusCode).toBe(403);
        }
    });

    it("lists every account, disabled ones included", async () => {
        const { accessToken } = (await login()).json();
        const listed = await app.server.inject({
            method: "GET",
            url: "/api/auth/accounts",
            headers: { authorization: `Bearer ${accessToken}` }
        });
        expect(listed.statusCode).toBe(200);
        const accounts = listed.json() as { id: string; email: string; disabledAt: string | null }[];
        expect(accounts.map((account) => account.id)).toContain(adminId);
        expect(accounts.every((account) => "disabledAt" in account)).toBe(true);
    });

    it("withdraws an invitation that was never redeemed", async () => {
        const { accessToken } = (await login()).json();
        const asAdmin = { authorization: `Bearer ${accessToken}` };
        const email = `${emailPrefix}-recalled@example.test`;
        const created = await app.server.inject({
            method: "POST",
            url: "/api/auth/invites",
            headers: asAdmin,
            payload: { email, role: "member", ttlHours: 24 }
        });
        expect(created.statusCode).toBe(201);
        const token = created.json().token as string;

        const revoked = await app.server.inject({
            method: "DELETE",
            url: `/api/auth/invites/${created.json().id}`,
            headers: asAdmin
        });
        expect(revoked.statusCode).toBe(204);

        // An invitation is a bearer credential good for thirty days. Withdrawing one has to mean it.
        const attempted = await app.server.inject({
            method: "POST",
            url: "/api/auth/invites/redeem",
            payload: { token, displayName: "Too late", password: "another-long-password" }
        });
        expect(attempted.statusCode).toBe(404);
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
