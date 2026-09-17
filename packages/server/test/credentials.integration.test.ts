import { sql } from "drizzle-orm";
import { generate } from "otplib";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword, verifyPassword } from "../src/auth/passwords.js";
import { loadConfig, type Config } from "../src/config.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { identities, sessions, users, webauthnChallenges, webauthnCredentials } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";

/**
 * The credentials a person holds and can change themselves: their password, a TOTP factor, the
 * devices they are signed in on, and their passkeys (ADR 0068).
 *
 * An integration test for the same reason `auth.integration.test.ts` is one — every interesting rule
 * here is about *rows*: which session families survive a password change, whether a challenge can be
 * answered twice, whether the last way into an account can be removed.
 *
 * What is deliberately **not** here is a full WebAuthn round trip. Forging an attestation would mean
 * reimplementing an authenticator, and a test that passes because our fake agrees with our verifier
 * proves nothing about a real one. The credential path is exercised end to end in
 * `e2e/passkeys.spec.ts`, against Chromium's virtual authenticator, which is a real implementation of
 * the other side.
 */
const emailPrefix = `cred-${Date.now()}`;
const password = "test-password-not-secret";

let config: Config;
let app: App;
let db: Database;
let close: () => Promise<void>;
let userId: string;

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

    userId = uuidv7();
    await db.insert(users).values({
        id: userId,
        email: `${emailPrefix}@example.test`,
        displayName: "Test Person",
        role: "member",
        passwordHash: await hashPassword(password)
    });
    await db.insert(identities).values({ id: uuidv7(), userId, provider: "local", subject: userId });
});

afterAll(async () => {
    if (db) {
        const owned = sql`${sessions.userId} in (select id from "user" where email like ${`${emailPrefix}%`})`;
        await db.delete(sessions).where(owned);
        await db
            .delete(webauthnCredentials)
            .where(sql`${webauthnCredentials.userId} in (select id from "user" where email like ${`${emailPrefix}%`})`);
        await db.delete(webauthnChallenges).where(sql`${webauthnChallenges.userId} = ${userId}`);
        await db
            .delete(identities)
            .where(sql`${identities.userId} in (select id from "user" where email like ${`${emailPrefix}%`})`);
        await db.delete(users).where(sql`${users.email} like ${`${emailPrefix}%`}`);
    }
    await app?.close();
    await close?.();
});

/** Signs in and hands back the access token, so each test can hold its own device's session. */
async function signIn(pass = password, totpCode?: string): Promise<string> {
    const response = await app.server.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { email: `${emailPrefix}@example.test`, password: pass, ...(totpCode ? { totpCode } : {}) }
    });
    expect(response.statusCode).toBe(200);
    return response.json().accessToken as string;
}

function as(token: string) {
    return { authorization: `Bearer ${token}` };
}

async function currentPasswordIs(value: string): Promise<void> {
    const [row] = await db
        .select({ hash: users.passwordHash })
        .from(users)
        .where(sql`${users.id} = ${userId}`);
    expect(await verifyPassword(row!.hash!, value)).toBe(true);
}

describe("changing a password", () => {
    it("refuses the wrong current password, and one that is not a change at all", async () => {
        const token = await signIn();

        const wrong = await app.server.inject({
            method: "POST",
            url: "/api/auth/me/password",
            headers: as(token),
            payload: { currentPassword: "not-it", newPassword: "a-brand-new-password" }
        });
        expect(wrong.statusCode).toBe(401);

        const same = await app.server.inject({
            method: "POST",
            url: "/api/auth/me/password",
            headers: as(token),
            payload: { currentPassword: password, newPassword: password }
        });
        expect(same.statusCode).toBe(400);
        await currentPasswordIs(password);
    });

    it("refuses one shorter than the floor, at the schema rather than in the service", async () => {
        const token = await signIn();
        const short = await app.server.inject({
            method: "POST",
            url: "/api/auth/me/password",
            headers: as(token),
            payload: { currentPassword: password, newPassword: "short" }
        });
        expect(short.statusCode).toBe(400);
    });

    it("changes it, and signs every other device out but this one", async () => {
        const other = await signIn();
        const mine = await signIn();
        const changed = "a-completely-different-password";

        const response = await app.server.inject({
            method: "POST",
            url: "/api/auth/me/password",
            headers: as(mine),
            payload: { currentPassword: password, newPassword: changed }
        });
        expect(response.statusCode).toBe(204);
        await currentPasswordIs(changed);

        // The other device's *family* is revoked, which is what its next refresh will discover. The
        // access token it holds is still inside its own lifetime, so this asserts on the rows.
        const live = await app.server.inject({ method: "GET", url: "/api/auth/sessions", headers: as(mine) });
        expect(live.statusCode).toBe(200);
        expect(live.json()).toHaveLength(1);
        expect(live.json()[0].current).toBe(true);
        expect(other).not.toBe(mine);

        // Put it back, so the rest of the file can sign in with the password it knows.
        const back = await app.server.inject({
            method: "POST",
            url: "/api/auth/me/password",
            headers: as(mine),
            payload: { currentPassword: changed, newPassword: password }
        });
        expect(back.statusCode).toBe(204);
    });
});

describe("enrolling in TOTP", () => {
    it("needs the password, confirms with a real code, and then gates the login", async () => {
        const token = await signIn();

        const noPassword = await app.server.inject({
            method: "POST",
            url: "/api/auth/me/totp",
            headers: as(token),
            payload: { password: "not-it" }
        });
        expect(noPassword.statusCode).toBe(401);

        const begun = await app.server.inject({
            method: "POST",
            url: "/api/auth/me/totp",
            headers: as(token),
            payload: { password }
        });
        expect(begun.statusCode).toBe(200);
        const { secret, uri } = begun.json();
        expect(secret).toBeTypeOf("string");
        expect(uri).toContain("otpauth://");

        // Unconfirmed: the secret exists and the factor does not, so the login is untouched.
        const [before] = await db
            .select({ enabled: users.totpEnabled })
            .from(users)
            .where(sql`${users.id} = ${userId}`);
        expect(before!.enabled).toBe(false);
        await signIn();

        const wrong = await app.server.inject({
            method: "POST",
            url: "/api/auth/me/totp/confirm",
            headers: as(token),
            payload: { code: "000000" }
        });
        expect(wrong.statusCode).toBe(400);

        const confirmed = await app.server.inject({
            method: "POST",
            url: "/api/auth/me/totp/confirm",
            headers: as(token),
            payload: { code: await generate({ secret }) }
        });
        expect(confirmed.statusCode).toBe(200);
        expect(confirmed.json().totpEnabled).toBe(true);

        // The password alone is now the first of two steps.
        const halfway = await app.server.inject({
            method: "POST",
            url: "/api/auth/login",
            payload: { email: `${emailPrefix}@example.test`, password }
        });
        expect(halfway.statusCode).toBe(401);
        expect(halfway.json()).toEqual({ totpRequired: true });
        await signIn(password, await generate({ secret }));

        const removed = await app.server.inject({
            method: "DELETE",
            url: "/api/auth/me/totp",
            headers: as(token),
            payload: { password }
        });
        expect(removed.statusCode).toBe(200);
        expect(removed.json().totpEnabled).toBe(false);
        // Forgotten, not merely switched off: re-enrolling generates a new secret.
        const [after] = await db
            .select({ secret: users.totpSecret })
            .from(users)
            .where(sql`${users.id} = ${userId}`);
        expect(after!.secret).toBeNull();
        await signIn();
    });
});

describe("the devices you are signed in on", () => {
    it("lists one row per family, marks this one, and refuses to revoke it", async () => {
        await db.delete(sessions).where(sql`${sessions.userId} = ${userId}`);
        const mine = await signIn();
        await signIn();
        await signIn();

        const listed = await app.server.inject({ method: "GET", url: "/api/auth/sessions", headers: as(mine) });
        const rows = listed.json();
        expect(rows).toHaveLength(3);
        expect(rows.filter((row: { current: boolean }) => row.current)).toHaveLength(1);

        const self = rows.find((row: { current: boolean }) => row.current)!;
        const refused = await app.server.inject({
            method: "DELETE",
            url: `/api/auth/sessions/${self.familyId}`,
            headers: as(mine)
        });
        expect(refused.statusCode).toBe(400);

        const other = rows.find((row: { current: boolean }) => !row.current)!;
        const revoked = await app.server.inject({
            method: "DELETE",
            url: `/api/auth/sessions/${other.familyId}`,
            headers: as(mine)
        });
        expect(revoked.statusCode).toBe(204);

        const remaining = await app.server.inject({ method: "GET", url: "/api/auth/sessions", headers: as(mine) });
        expect(remaining.json()).toHaveLength(2);

        const others = await app.server.inject({
            method: "POST",
            url: "/api/auth/sessions/revoke-others",
            headers: as(mine)
        });
        expect(others.json()).toEqual({ revoked: 1 });

        const alone = await app.server.inject({ method: "GET", url: "/api/auth/sessions", headers: as(mine) });
        expect(alone.json()).toHaveLength(1);
        expect(alone.json()[0].current).toBe(true);
    });

    /**
     * The bug this is here for: the first version of `listSessions` read a page of rows and grouped
     * them in the process, so on an account with more dead rows than the page held it answered with
     * an empty list — a person signed in on no devices, while looking at the screen that said so.
     * Nothing caught it, because every account in every other test is minutes old.
     *
     * `session` is pruned by nothing (`pruneSessions` has been waiting for a job since Milestone 4),
     * and the development admin had 8,032 rows and 4,242 live families when this was found.
     */
    it("finds this device behind a thousand dead rows", async () => {
        await db.delete(sessions).where(sql`${sessions.userId} = ${userId}`);
        const long = new Date(Date.now() - 400 * 24 * 3600_000);
        await db.insert(sessions).values(
            Array.from({ length: 1200 }, () => {
                const id = uuidv7();
                return {
                    id,
                    userId,
                    familyId: uuidv7(),
                    tokenHash: `dead-${id}`,
                    issuedAt: long,
                    expiresAt: long,
                    revokedAt: long
                };
            })
        );

        const token = await signIn();
        const listed = await app.server.inject({ method: "GET", url: "/api/auth/sessions", headers: as(token) });
        expect(listed.statusCode).toBe(200);
        const rows = listed.json() as Array<{ current: boolean }>;
        expect(rows).toHaveLength(1);
        expect(rows[0]!.current).toBe(true);

        await db.delete(sessions).where(sql`${sessions.userId} = ${userId}`);
    });
});

describe("passkeys", () => {
    it("says whether this deployment can carry one, without being signed in", async () => {
        const response = await app.server.inject({ method: "GET", url: "/api/auth/passkeys/support" });
        expect(response.statusCode).toBe(200);
        // The test config's PUBLIC_ORIGIN is loopback, which is a secure context.
        expect(response.json()).toEqual({ available: true, reason: "" });
    });

    it("refuses a challenge to a session that cannot produce the password", async () => {
        // A passkey signs in on its own and survives a password change, so a live token is not
        // enough on its own to add one (security audit 2026-09-07, M4).
        const token = await signIn();
        const wrong = await app.server.inject({
            method: "POST",
            url: "/api/auth/passkeys/challenge",
            headers: as(token),
            payload: { password: "not-it" }
        });
        expect(wrong.statusCode).toBe(401);

        const missing = await app.server.inject({
            method: "POST",
            url: "/api/auth/passkeys/challenge",
            headers: as(token),
            payload: {}
        });
        expect(missing.statusCode).toBe(401);
    });

    it("asks an account with no password for a sign-in minutes old instead", async () => {
        /*
         * The branch that used to return outright (security review 2026-09-17, L1). An account that
         * signs in by passkey alone has no password to be asked for, and a stolen access token was
         * therefore all it took to enrol another passkey on it — a credential that survives everything
         * the owner can rotate. What it is asked for instead is the one proof the server already
         * holds: this session began when somebody presented the passkey.
         */
        const token = await signIn();
        await db
            .update(users)
            .set({ passwordHash: null })
            .where(sql`${users.id} = ${userId}`);

        try {
            const fresh = await app.server.inject({
                method: "POST",
                url: "/api/auth/passkeys/challenge",
                headers: as(token),
                payload: {}
            });
            expect(fresh.statusCode).toBe(200);

            // The same token, on a session that began this morning.
            await db
                .update(sessions)
                .set({ issuedAt: new Date(Date.now() - 6 * 3600_000) })
                .where(sql`${sessions.userId} = ${userId}`);
            const stale = await app.server.inject({
                method: "POST",
                url: "/api/auth/passkeys/challenge",
                headers: as(token),
                payload: {}
            });
            expect(stale.statusCode).toBe(401);
            expect(stale.json().error.message).toMatch(/Sign in again/);
        } finally {
            // Restored whatever happened above: everything after this signs in with the password.
            await db
                .update(users)
                .set({ passwordHash: await hashPassword(password) })
                .where(sql`${users.id} = ${userId}`);
        }
    });

    it("issues a registration challenge that carries this account, and can be used once", async () => {
        const token = await signIn();
        const challenge = await app.server.inject({
            method: "POST",
            url: "/api/auth/passkeys/challenge",
            headers: as(token),
            payload: { password }
        });
        expect(challenge.statusCode).toBe(200);
        const { challengeId, options } = challenge.json();
        expect(options.rp.id).toBe(new URL(config.PUBLIC_ORIGIN).hostname);
        expect(options.challenge).toBeTypeOf("string");

        // Answered with rubbish, it fails — and it is gone either way, so the second attempt cannot
        // even get as far as being wrong about the same challenge.
        const first = await app.server.inject({
            method: "POST",
            url: "/api/auth/passkeys",
            headers: as(token),
            payload: { challengeId, response: { id: "nonsense" } }
        });
        expect(first.statusCode).toBe(400);

        const second = await app.server.inject({
            method: "POST",
            url: "/api/auth/passkeys",
            headers: as(token),
            payload: { challengeId, response: { id: "nonsense" } }
        });
        expect(second.statusCode).toBe(400);
        expect(second.json().error.message).toContain("expired");
    });

    it("issues a login challenge that names nobody", async () => {
        const response = await app.server.inject({ method: "POST", url: "/api/auth/passkeys/login/challenge" });
        expect(response.statusCode).toBe(200);
        // Discoverable: no `allowCredentials`, so the authenticator is what says whose account it is.
        expect(response.json().options.allowCredentials ?? []).toEqual([]);
    });

    it("lists, renames and removes — and refuses to remove the last way in", async () => {
        const token = await signIn();
        const passkeyId = uuidv7();
        // Inserted rather than registered: everything below is about the *rows*, and forging an
        // attestation to reach them would be testing our own forgery. See the note at the top.
        await db.insert(webauthnCredentials).values({
            id: passkeyId,
            userId,
            credentialId: `test-credential-${passkeyId}`,
            publicKey: new Uint8Array([1, 2, 3]),
            label: "A test key",
            deviceType: "multiDevice",
            backedUp: true
        });

        const listed = await app.server.inject({ method: "GET", url: "/api/auth/passkeys", headers: as(token) });
        expect(listed.json()).toHaveLength(1);
        expect(listed.json()[0].label).toBe("A test key");
        // The key material is the server's business and never leaves it.
        expect(JSON.stringify(listed.json())).not.toContain("publicKey");

        const renamed = await app.server.inject({
            method: "PATCH",
            url: `/api/auth/passkeys/${passkeyId}`,
            headers: as(token),
            payload: { label: "The laptop" }
        });
        expect(renamed.json().label).toBe("The laptop");

        // With a password on the account, the last passkey may go.
        const removed = await app.server.inject({
            method: "DELETE",
            url: `/api/auth/passkeys/${passkeyId}`,
            headers: as(token)
        });
        expect(removed.statusCode).toBe(204);

        // Without one, it may not: it would be the only way in.
        await db.insert(webauthnCredentials).values({
            id: passkeyId,
            userId,
            credentialId: `test-credential-${passkeyId}`,
            publicKey: new Uint8Array([1, 2, 3]),
            label: "The only key"
        });
        await db
            .update(users)
            .set({ passwordHash: null })
            .where(sql`${users.id} = ${userId}`);
        const refused = await app.server.inject({
            method: "DELETE",
            url: `/api/auth/passkeys/${passkeyId}`,
            headers: as(token)
        });
        expect(refused.statusCode).toBe(409);

        await db
            .update(users)
            .set({ passwordHash: await hashPassword(password) })
            .where(sql`${users.id} = ${userId}`);
        await db.delete(webauthnCredentials).where(sql`${webauthnCredentials.id} = ${passkeyId}`);
    });

    it("does not let one account's challenge be answered on another's behalf", async () => {
        const token = await signIn();
        const stranger = uuidv7();
        await db.insert(webauthnChallenges).values({
            id: stranger,
            userId: null,
            purpose: "register",
            challenge: "someone-elses",
            expiresAt: new Date(Date.now() + 60_000)
        });
        const response = await app.server.inject({
            method: "POST",
            url: "/api/auth/passkeys",
            headers: as(token),
            payload: { challengeId: stranger, response: { id: "nonsense" } }
        });
        expect(response.statusCode).toBe(400);
        expect(response.json().error.message).toContain("expired");
    });
});
