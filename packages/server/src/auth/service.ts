import type {
    AdminUser,
    AdminUserUpdate,
    AuthResult,
    Invite,
    SessionSummary,
    User,
    UserRole,
    UserSettings,
    UserProfileUpdate,
    UserSettingsUpdate
} from "@note/protocol";
import { and, eq, isNull, lt, ne, or, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import type { Config } from "../config.js";
import type { Database } from "../db/index.js";
import { apiTokens, identities, invites, sessions, users, type SessionRow, type UserRow } from "../db/schema.js";
import { badRequest, conflict, forbidden, notFound, unauthorized } from "../http/errors.js";
import type { Logger } from "../logger.js";
import { forgetFamilyDevices, forgetOtherFamilyDevices, forgetUserDevices } from "../push/families.js";
import { fakeVerify, hashPassword, needsRehash, verifyPassword } from "./passwords.js";
import { generateOpaqueToken, hashOpaqueToken, signAccessToken } from "./tokens.js";
import { generateTotpSecret, totpEnrolmentUri, verifyTotp } from "./totp.js";

/**
 * How many devices the list will show. A cap rather than a page: past a few dozen the question has
 * stopped being "which of my machines is this" and become "sign the others out", which is one button.
 */
const sessionListLimit = 50;

export interface SessionMeta {
    userAgent?: string | undefined;
    ip?: string | undefined;
}

/** What a successful authentication yields. The refresh token is the caller's to put in a cookie. */
export interface IssuedSession extends AuthResult {
    refreshToken: string;
}

/** Signals that the password was right but a TOTP code is still required. */
export class TotpRequiredError extends Error {
    constructor() {
        super("TOTP code required");
        this.name = "TotpRequiredError";
    }
}

/**
 * How recently the session must have begun for an account with no password to be let past
 * re-authentication. Long enough to find the settings panel after signing in, short enough that a
 * token lifted from somewhere is past it.
 */
const freshSignInMs = 5 * 60 * 1000;

/** A user row as the administrator's view of it: the user DTO plus when it was disabled. */
function toAdminUserDto(row: UserRow): AdminUser {
    return { ...toUserDto(row), disabledAt: row.disabledAt?.toISOString() ?? null };
}

/** A user row as the wire's `User`. */
function toUserDto(row: UserRow): User {
    return {
        id: row.id,
        email: row.email,
        displayName: row.displayName,
        role: row.role,
        totpEnabled: row.totpEnabled,
        settings: row.settings,
        createdAt: row.createdAt.toISOString()
    };
}

/** Accounts and sessions: login, refresh, invitations, credentials, and revoking what an account holds. */
export class AuthService {
    /**
     * Set by the app to the connection registry's `closeUser`. A callback rather than an injected
     * registry, for the same reason `ContainerService.onChange` is one: this service stays usable in
     * a test with no WebSocket anywhere in sight.
     *
     * It fires whenever every session of an account is revoked at once — an administrator disabling
     * it or changing its role. Revoking the refresh family ends the account's *next* request; this
     * ends the ones already in flight on an open socket.
     */
    onSessionsRevoked: ((userId: string, reason: string) => void) | undefined;

    constructor(
        private readonly db: Database,
        private readonly config: Config,
        private readonly log: Logger
    ) {}

    async login(
        email: string,
        password: string,
        totpCode: string | undefined,
        meta: SessionMeta
    ): Promise<IssuedSession> {
        const [user] = await this.db
            .select()
            .from(users)
            .where(sql`lower(${users.email}) = lower(${email})`)
            .limit(1);

        if (!user || !user.passwordHash) {
            // Equalise timing whether or not the address exists, and whether or not it has a password
            // (an SSO-only account must not be distinguishable from a missing one).
            await fakeVerify();
            throw unauthorized("Invalid email or password");
        }

        const ok = await verifyPassword(user.passwordHash, password);
        if (!ok) {
            throw unauthorized("Invalid email or password");
        }

        if (user.disabledAt) {
            throw forbidden("This account is disabled");
        }

        if (user.totpEnabled) {
            if (!totpCode) {
                throw new TotpRequiredError();
            }
            if (!user.totpSecret || !(await verifyTotp(user.totpSecret, totpCode))) {
                throw unauthorized("Invalid authentication code");
            }
        }

        if (needsRehash(user.passwordHash)) {
            const upgraded = await hashPassword(password);
            await this.db
                .update(users)
                .set({ passwordHash: upgraded, updatedAt: new Date() })
                .where(eq(users.id, user.id));
            this.log.info({ userId: user.id }, "upgraded password hash parameters");
        }

        const issued = await this.issue(user, uuidv7(), meta);
        return issued.result;
    }

    /**
     * Rotates a refresh token. The presented token is invalidated whether or not the rotation
     * succeeds, and re-presenting an already-rotated token revokes the entire family — the cookie was
     * captured, so both the thief and the victim are logged out — **unless the rotation's answer was
     * lost** (see {@link refreshAgain}).
     */
    async refresh(refreshToken: string, meta: SessionMeta): Promise<IssuedSession> {
        const tokenHash = hashOpaqueToken(refreshToken);
        const [session] = await this.db.select().from(sessions).where(eq(sessions.tokenHash, tokenHash)).limit(1);

        if (!session) {
            throw unauthorized("Invalid session");
        }

        if (session.revokedAt) {
            return this.refreshAgain(session, meta);
        }

        if (session.expiresAt.getTime() <= Date.now()) {
            throw unauthorized("Session expired");
        }

        const user = await this.sessionUser(session);
        const issued = await this.issue(user, session.familyId, meta);

        await this.db
            .update(sessions)
            .set({ revokedAt: new Date(), lastUsedAt: new Date(), replacedBy: issued.sessionId })
            .where(eq(sessions.id, session.id));

        return issued.result;
    }

    async logout(refreshToken: string): Promise<void> {
        const tokenHash = hashOpaqueToken(refreshToken);
        const [session] = await this.db.select().from(sessions).where(eq(sessions.tokenHash, tokenHash)).limit(1);
        if (session) {
            await this.revokeFamily(session.userId, session.familyId);
        }
    }

    async logoutAll(userId: string, reason = "Session revoked"): Promise<void> {
        await this.db
            .update(sessions)
            .set({ revokedAt: new Date() })
            .where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt)));
        // And the phones: a push registration lives as long as the session it was made on (M8).
        await forgetUserDevices(this.db, userId);
        // The sockets too. A refresh family is what the *next* request presents; a socket presented
        // its credential once, when it opened, and would otherwise keep reading until the access
        // token behind it lapsed — which for a disabled account is the whole of what disabling was
        // meant to stop.
        this.onSessionsRevoked?.(userId, reason);
    }

    async findUser(userId: string): Promise<User | undefined> {
        const [user] = await this.db.select().from(users).where(eq(users.id, userId)).limit(1);
        if (!user || user.disabledAt) {
            return undefined;
        }
        return toUserDto(user);
    }

    /** This user's platform preferences, or an empty set for an account that has none yet. */
    async settingsOf(userId: string): Promise<UserSettings> {
        const [row] = await this.db
            .select({ settings: users.settings })
            .from(users)
            .where(eq(users.id, userId))
            .limit(1);
        return row?.settings ?? {};
    }

    /**
     * Merges a patch into the user's platform preferences.
     *
     * Shallow, and read-modify-write inside one statement rather than in the process: two tabs
     * changing two different preferences at the same time must not have the later write erase the
     * earlier one, which is exactly what sending a whole settings object back would do. `||` on
     * jsonb is a right-biased merge of the top level, which is the level these keys live at.
     */
    async updateSettings(userId: string, patch: UserSettingsUpdate): Promise<User> {
        const [row] = await this.db
            .update(users)
            .set({ settings: sql`${users.settings} || ${JSON.stringify(patch)}::jsonb`, updatedAt: new Date() })
            .where(eq(users.id, userId))
            .returning();
        if (!row) {
            throw unauthorized("Account no longer exists");
        }
        return toUserDto(row);
    }

    /** Renaming yourself. Everything that shows the name reads it from this row, so this is all of it. */
    async updateProfile(userId: string, patch: UserProfileUpdate): Promise<User> {
        const [row] = await this.db
            .update(users)
            .set({ displayName: patch.displayName, updatedAt: new Date() })
            .where(eq(users.id, userId))
            .returning();
        if (!row) {
            throw unauthorized("Account no longer exists");
        }
        return toUserDto(row);
    }

    // --- your own credentials (M13; the settings dialog's stubs) ------------------------------------

    /**
     * Changes a password, and signs every other device out.
     *
     * The second half is the part that matters. A password is changed for two reasons — it was weak,
     * or somebody else has it — and in the second case leaving the other sessions alive changes
     * nothing at all: the thief holds a refresh family, not the password. So the families go, all but
     * the one asking. There is no setting for it, because "change my password but leave the intruder
     * signed in" is not a thing anybody wants.
     */
    async changePassword(
        userId: string,
        currentFamilyId: string,
        currentPassword: string,
        newPassword: string
    ): Promise<void> {
        const user = await this.existingUser(userId);
        if (!user.passwordHash) {
            throw badRequest("This account has no password to change");
        }
        if (!(await verifyPassword(user.passwordHash, currentPassword))) {
            throw unauthorized("That is not your current password");
        }
        if (await verifyPassword(user.passwordHash, newPassword)) {
            throw badRequest("That is the password you already have");
        }

        await this.db
            .update(users)
            .set({ passwordHash: await hashPassword(newPassword), updatedAt: new Date() })
            .where(eq(users.id, userId));
        const revoked = await this.revokeOtherFamilies(userId, currentFamilyId);
        // And every personal access token, for the reason above carried to its end. If somebody else
        // has the password then they could mint one, and a token outlives the sessions this method
        // has just taken away by up to a year — so a password change that left them alive would be a
        // door closed beside one still open (audit M3). Revoked rather than deleted: the list still
        // shows what was there and when it stopped.
        const tokens = await this.db
            .update(apiTokens)
            .set({ revokedAt: new Date() })
            .where(and(eq(apiTokens.userId, userId), isNull(apiTokens.revokedAt)))
            .returning({ id: apiTokens.id });
        this.log.info({ userId, revoked, tokens: tokens.length }, "a password was changed");
    }

    /**
     * Begins TOTP enrolment: a secret is generated and stored **unconfirmed**.
     *
     * `totpEnabled` is the gate and stays false until a code proves the secret arrived intact, so an
     * enrolment abandoned halfway leaves an account that still signs in with its password alone. The
     * password is re-asked here rather than at the end because this is the step that hands out a
     * credential; somebody who walks up to an unlocked screen must not be able to take one.
     */
    async beginTotp(userId: string, password: string): Promise<{ secret: string; uri: string }> {
        const user = await this.requirePassword(userId, password);
        if (user.totpEnabled) {
            throw conflict("This account already has an authenticator app; remove it first");
        }
        const secret = generateTotpSecret();
        await this.db.update(users).set({ totpSecret: secret, updatedAt: new Date() }).where(eq(users.id, userId));
        return { secret, uri: totpEnrolmentUri(secret, user.email) };
    }

    /** Confirms the secret by verifying one code from it, and turns the factor on. */
    async confirmTotp(userId: string, code: string): Promise<User> {
        const user = await this.existingUser(userId);
        if (user.totpEnabled) {
            throw conflict("This account already has an authenticator app");
        }
        if (!user.totpSecret) {
            throw badRequest("Start the enrolment again: there is no secret waiting to be confirmed");
        }
        if (!(await verifyTotp(user.totpSecret, code))) {
            throw badRequest("That code does not match. Check the clock on the device generating it.");
        }
        const [row] = await this.db
            .update(users)
            .set({ totpEnabled: true, updatedAt: new Date() })
            .where(eq(users.id, userId))
            .returning();
        this.log.info({ userId }, "an authenticator app was enrolled");
        return toUserDto(row!);
    }

    /** Turns the factor off and forgets the secret, so re-enrolling generates a new one. */
    async disableTotp(userId: string, password: string): Promise<User> {
        await this.requirePassword(userId, password);
        const [row] = await this.db
            .update(users)
            .set({ totpEnabled: false, totpSecret: null, updatedAt: new Date() })
            .where(eq(users.id, userId))
            .returning();
        if (!row) {
            throw unauthorized("Account no longer exists");
        }
        this.log.info({ userId }, "an authenticator app was removed");
        return toUserDto(row);
    }

    // --- the devices you are signed in on ------------------------------------------------------------

    /**
     * Every device with a live session, most recently used first.
     *
     * A *family* is a device: rotation replaces the token on every refresh, so the rows are links in a
     * chain and the chain is what somebody means by "my laptop". `startedAt` is therefore the oldest
     * link's, and the description is the newest link's — a family that moved between networks should
     * say where it is now, not where it began.
     *
     * **Grouped in SQL, and it has to be.** The first version of this read a page of rows and reduced
     * them in the process, which is wrong twice over on a table nothing prunes: the development
     * admin has 8,032 rows and 4,242 live families, so the *oldest* page held nothing live at all and
     * the panel showed a person signed in on no devices while they were looking at it. Neither the
     * unit tests nor the browser specs caught it — they run against accounts a few minutes old, where
     * every row fits in one page. See `pruneSessions`, which has been waiting for a job since
     * Milestone 4 and is what those 8,032 rows are.
     */
    async listSessions(userId: string, currentFamilyId: string): Promise<SessionSummary[]> {
        const rows = await this.db.execute<{
            family_id: string;
            user_agent: string | null;
            ip: string | null;
            started_at: Date;
            last_used_at: Date;
        }>(sql`
            select distinct on (newest.family_id)
                newest.family_id, newest.user_agent, newest.ip, live.started_at, live.last_used_at
            from ${sessions} newest
            join (
                select family_id,
                       min(issued_at) as started_at,
                       max(coalesce(last_used_at, issued_at)) as last_used_at
                from ${sessions}
                where user_id = ${userId}
                group by family_id
                -- A family is live if *any* link of it is. Rotation revokes the presented token on
                -- every refresh, so all but the newest row of a perfectly healthy device is revoked.
                having bool_or(revoked_at is null and expires_at > now())
            ) live on live.family_id = newest.family_id
            where newest.user_id = ${userId}
            -- distinct on keeps the first row of each group, and this order makes that the newest
            -- link: a family that moved between networks says where it is now, not where it began.
            order by newest.family_id, newest.issued_at desc
        `);

        return rows
            .map((row) => ({
                familyId: row.family_id,
                userAgent: row.user_agent,
                ip: row.ip,
                startedAt: new Date(row.started_at).toISOString(),
                lastUsedAt: new Date(row.last_used_at).toISOString(),
                current: row.family_id === currentFamilyId
            }))
            .sort((left, right) => right.lastUsedAt.localeCompare(left.lastUsedAt))
            .slice(0, sessionListLimit);
    }

    /**
     * Ends one other device's session. The current one is refused: signing yourself out is what the
     * sign-out button is, and a list where one row silently means something else is a list that gets
     * clicked by accident.
     */
    async revokeSession(userId: string, currentFamilyId: string, familyId: string): Promise<void> {
        if (familyId === currentFamilyId) {
            throw badRequest("That is this device. Use sign out.");
        }
        const [row] = await this.db
            .select({ id: sessions.id })
            .from(sessions)
            .where(and(eq(sessions.userId, userId), eq(sessions.familyId, familyId)))
            .limit(1);
        if (!row) {
            throw notFound("No such session");
        }
        await this.revokeFamily(userId, familyId);
        this.log.info({ userId, familyId }, "a session was revoked by its owner");
    }

    /** Signs every device out but this one, and says how many that was. */
    async revokeOtherSessions(userId: string, currentFamilyId: string): Promise<number> {
        const revoked = await this.revokeOtherFamilies(userId, currentFamilyId);
        this.log.info({ userId, revoked }, "the other sessions were signed out by their owner");
        return revoked;
    }

    /**
     * Issues a session for somebody a passkey has already identified (ADR 0068).
     *
     * The credential was verified by `PasskeyService`; what is left is what login does after the
     * password check and before the token — the disabled-account gate. TOTP is deliberately not
     * asked for: see the note at the top of `passkeys.ts`.
     */
    async loginWithPasskey(userId: string, meta: SessionMeta): Promise<IssuedSession> {
        const user = await this.existingUser(userId);
        if (user.disabledAt) {
            throw forbidden("This account is disabled");
        }
        const issued = await this.issue(user, uuidv7(), meta);
        return issued.result;
    }

    // --- administration ----------------------------------------------------------------------------------

    /**
     * Every account, for the administrator who has to be able to answer "who is on this instance".
     *
     * Disabled accounts are included and say so. The whole point of this listing is the moment
     * somebody leaves or an account is phished, and a listing that hid the ones already dealt with
     * would be at its least useful exactly then.
     */
    async listAccounts(): Promise<AdminUser[]> {
        const rows = await this.db
            .select()
            .from(users)
            .orderBy(sql`lower(${users.email})`);
        return rows.map(toAdminUserDto);
    }

    /**
     * Disables, re-enables or changes the role of somebody else's account.
     *
     * Two things are refused, both about the same failure: an administrator acting on themselves. It
     * is the only change that can leave an instance with nobody able to make the next one, and the
     * accident it prevents — demoting yourself while tidying up the account list — is unrecoverable
     * without a database session, which is the situation this route exists to end.
     *
     * Sessions are revoked whenever the answer to "what may this account do" changes. Disabling is
     * obvious. A role change matters for a subtler reason: the role travels **inside the access
     * token**, so a demoted administrator would keep administrative claims until the token lapsed.
     * Ending the refresh chain makes the next request re-authenticate and the change immediate.
     */
    async updateAccount(actorId: string, userId: string, patch: AdminUserUpdate): Promise<AdminUser> {
        if (actorId === userId) {
            throw forbidden("An administrator cannot change their own role or disable their own account");
        }
        const [existing] = await this.db.select().from(users).where(eq(users.id, userId)).limit(1);
        if (!existing) {
            throw notFound("No such account");
        }

        const disabledAt =
            patch.disabled === undefined ? undefined : patch.disabled ? (existing.disabledAt ?? new Date()) : null;
        const [updated] = await this.db
            .update(users)
            .set({
                ...(patch.role !== undefined && { role: patch.role }),
                ...(disabledAt !== undefined && { disabledAt }),
                updatedAt: new Date()
            })
            .where(eq(users.id, userId))
            .returning();
        if (!updated) {
            throw notFound("No such account");
        }

        const roleChanged = patch.role !== undefined && patch.role !== existing.role;
        if (roleChanged || updated.disabledAt) {
            await this.logoutAll(userId, updated.disabledAt ? "This account is disabled" : "This account has changed");
        }
        this.log.info(
            { actorId, userId, role: updated.role, disabled: Boolean(updated.disabledAt) },
            "an administrator changed an account"
        );
        return toAdminUserDto(updated);
    }

    // --- invites ---------------------------------------------------------------------------------

    async createInvite(createdBy: string, email: string, role: UserRole, ttlHours: number): Promise<Invite> {
        const [existing] = await this.db
            .select({ id: users.id })
            .from(users)
            .where(sql`lower(${users.email}) = lower(${email})`)
            .limit(1);
        if (existing) {
            throw conflict("An account with that email already exists");
        }

        const token = generateOpaqueToken();
        const expiresAt = new Date(Date.now() + ttlHours * 3600_000);
        const [row] = await this.db
            .insert(invites)
            .values({
                id: uuidv7(),
                email,
                role,
                tokenHash: hashOpaqueToken(token),
                createdBy,
                expiresAt
            })
            .returning();

        return {
            id: row!.id,
            email: row!.email,
            role: row!.role,
            expiresAt: row!.expiresAt.toISOString(),
            createdAt: row!.createdAt.toISOString(),
            redeemedAt: null,
            // The only moment the plaintext token exists outside the invitee's link.
            token
        };
    }

    async redeemInvite(
        token: string,
        displayName: string,
        password: string,
        meta: SessionMeta
    ): Promise<IssuedSession> {
        const tokenHash = hashOpaqueToken(token);
        const [invite] = await this.db.select().from(invites).where(eq(invites.tokenHash, tokenHash)).limit(1);

        if (!invite) {
            throw notFound("This invitation is not valid");
        }
        if (invite.redeemedAt) {
            throw conflict("This invitation has already been used");
        }
        if (invite.expiresAt.getTime() <= Date.now()) {
            throw badRequest("This invitation has expired");
        }

        const userId = uuidv7();
        const passwordHash = await hashPassword(password);

        const user = await this.db.transaction(async (tx) => {
            const [created] = await tx
                .insert(users)
                .values({
                    id: userId,
                    email: invite.email,
                    displayName,
                    role: invite.role,
                    passwordHash
                })
                .returning();

            await tx.insert(identities).values({
                id: uuidv7(),
                userId,
                provider: "local",
                subject: userId
            });

            await tx
                .update(invites)
                .set({ redeemedAt: new Date(), redeemedUserId: userId })
                .where(eq(invites.id, invite.id));

            return created!;
        });

        this.log.info({ userId: user.id, email: user.email }, "invite redeemed");
        const issued = await this.issue(user, uuidv7(), meta);
        return issued.result;
    }

    async listInvites(): Promise<Invite[]> {
        const rows = await this.db
            .select()
            .from(invites)
            .orderBy(sql`${invites.createdAt} desc`)
            .limit(200);
        return rows.map((row) => ({
            id: row.id,
            email: row.email,
            role: row.role,
            expiresAt: row.expiresAt.toISOString(),
            createdAt: row.createdAt.toISOString(),
            redeemedAt: row.redeemedAt?.toISOString() ?? null
        }));
    }

    /**
     * Withdraws an unredeemed invitation. An invitation is a bearer credential good for creating an
     * account for up to thirty days, and until now the only way to take one back was to wait.
     *
     * A redeemed one is refused rather than deleted: the account already exists, the row is the record
     * of where it came from, and what the caller actually wants in that case is to disable the account.
     */
    async revokeInvite(invitedBy: string, inviteId: string): Promise<void> {
        const [invite] = await this.db.select().from(invites).where(eq(invites.id, inviteId)).limit(1);
        if (!invite) {
            throw notFound("No such invitation");
        }
        if (invite.redeemedAt) {
            throw conflict("That invitation has already been used; disable the account instead");
        }
        await this.db.delete(invites).where(eq(invites.id, inviteId));
        this.log.info({ inviteId, actorId: invitedBy, email: invite.email }, "invitation revoked");
    }

    // --- maintenance ------------------------------------------------------------------------------

    /** Drops sessions that can no longer be used. Scheduled once BullMQ exists (Milestone 4). */
    async pruneSessions(): Promise<number> {
        const cutoff = new Date(Date.now() - 7 * 24 * 3600_000);
        // Dead for a week rather than dead, for both columns. A row is also the evidence of when its
        // family began — see {@link requireFreshSignIn} — so deleting an expired one the moment it
        // expires could make a family that has been alive for a month look like a fresh sign-in.
        const deleted = await this.db
            .delete(sessions)
            .where(or(lt(sessions.expiresAt, cutoff), lt(sessions.revokedAt, cutoff)))
            .returning({ id: sessions.id });
        return deleted.length;
    }

    // --- internals --------------------------------------------------------------------------------

    /** Every family of this account except one, with their push registrations. Returns how many were still live. */
    private async revokeOtherFamilies(userId: string, keepFamilyId: string): Promise<number> {
        const revoked = await this.db
            .update(sessions)
            .set({ revokedAt: new Date() })
            .where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt), ne(sessions.familyId, keepFamilyId)))
            .returning({ familyId: sessions.familyId });
        await forgetOtherFamilyDevices(this.db, userId, keepFamilyId);
        return new Set(revoked.map((row) => row.familyId)).size;
    }

    /**
     * Proves the person at the keyboard owns the account, before it is handed a lasting credential.
     *
     * The same gate `beginTotp` puts in front of a second factor, and a passkey needs it more: one
     * signs in on its own and skips TOTP (`loginWithPasskey`), and a password change does not remove
     * it. So until this existed, anything holding a live access token — an unlocked screen, a token
     * out of a log, plugin code running in the page — could plant a credential that survived the
     * owner rotating everything they knew about (security audit 2026-09-07, M4).
     *
     * An account with no password cannot be asked for one: it signs in through an identity provider
     * or through the passkeys it already has, and demanding a password it has never had would leave
     * it unable to add a second one. That branch used to return, which is the whole gate missing for
     * exactly the accounts a stolen access token is most useful against (security review 2026-09-17,
     * L1). What it is asked for instead is a **sign-in a few minutes old**: the session family this
     * request arrived on began when somebody proved they hold the passkey or the identity, and that
     * proof is what the password would have been standing in for. A token taken from a log, a page
     * or an unlocked screen is on a family that began hours ago.
     *
     * A passkey assertion asked for here and now would be better, and needs a flow in the client that
     * does not exist; the window is the signal the server already has.
     */
    async reauthenticate(userId: string, password: string | undefined, familyId?: string): Promise<void> {
        const user = await this.existingUser(userId);
        if (!user.passwordHash) {
            await this.requireFreshSignIn(userId, familyId);
            this.log.info({ userId }, "an account with no password proved itself by having just signed in");
            return;
        }
        if (!password) {
            // Equalised with a wrong one, so that "this account has no password" is not something a
            // caller can learn by leaving the field out.
            await fakeVerify();
            throw unauthorized("That is not your password");
        }
        if (!(await verifyPassword(user.passwordHash, password))) {
            throw unauthorized("That is not your password");
        }
    }

    /**
     * That the session this request arrived on began within {@link freshSignInMs}.
     *
     * The family's oldest surviving row is when it began: a refresh rotates the row and keeps the
     * family, so `min(issued_at)` over the family is the moment somebody actually signed in. The one
     * thing that could make an old family look young is pruning its early rows, which is why
     * {@link pruneSessions} keeps a row until it has been dead for a week — an old family therefore
     * still has a row from at least that long ago, or none at all.
     */
    private async requireFreshSignIn(userId: string, familyId: string | undefined): Promise<void> {
        const [row] = familyId
            ? await this.db
                  .select({ startedAt: sql<Date | null>`min(${sessions.issuedAt})` })
                  .from(sessions)
                  .where(and(eq(sessions.userId, userId), eq(sessions.familyId, familyId)))
            : [];
        const startedAt = row?.startedAt ? new Date(row.startedAt).getTime() : 0;
        if (Date.now() - startedAt > freshSignInMs) {
            this.log.warn(
                { userId, familyId },
                "refused re-authentication on an old session of a passwordless account"
            );
            throw unauthorized("Sign in again before changing how this account is signed into");
        }
    }

    /** The account's row; throws `unauthorized` when the account no longer exists. */
    private async existingUser(userId: string): Promise<UserRow> {
        const [user] = await this.db.select().from(users).where(eq(users.id, userId)).limit(1);
        if (!user) {
            throw unauthorized("Account no longer exists");
        }
        return user;
    }

    private async requirePassword(userId: string, password: string): Promise<UserRow> {
        const user = await this.existingUser(userId);
        if (!user.passwordHash || !(await verifyPassword(user.passwordHash, password))) {
            throw unauthorized("That is not your password");
        }
        return user;
    }

    /** The live account a session belongs to; a disabled one revokes the family and refuses. */
    private async sessionUser(session: SessionRow): Promise<UserRow> {
        const [user] = await this.db.select().from(users).where(eq(users.id, session.userId)).limit(1);
        if (!user) {
            throw unauthorized("Invalid session");
        }
        if (user.disabledAt) {
            await this.revokeFamily(session.userId, session.familyId);
            throw forbidden("This account is disabled");
        }
        return user;
    }

    /**
     * A token presented after it was rotated: **a lost answer, or a stolen cookie**.
     *
     * A rotation commits whether or not its answer arrives, and on a phone it often does not — the
     * network drops mid-request, the app gives up after its deadline and keeps the old cookie, and the
     * next refresh presents a token the server rotated away. Treating that as theft revoked the family
     * and signed the phone out for good (2026-11-27, "offline sometimes signs me out").
     *
     * So the one case that can only be a lost answer is answered again: the presented token was
     * rotated by being presented (`lastUsedAt`), and its successor has **never been presented and is
     * still live**. That successor is revoked unused and a new one issued in the family. Detection
     * still holds: whoever holds that superseded successor presents a token that was revoked without
     * ever being used, which is the reuse below; and a successor someone already presented means two
     * parties hold the family, which is reuse too.
     */
    private async refreshAgain(session: SessionRow, meta: SessionMeta): Promise<IssuedSession> {
        const successor =
            session.lastUsedAt && session.replacedBy && session.expiresAt.getTime() > Date.now()
                ? (await this.db.select().from(sessions).where(eq(sessions.id, session.replacedBy)).limit(1))[0]
                : undefined;
        // Claimed atomically, so two presentations racing each other cannot both be answered.
        const claimed =
            successor && !successor.revokedAt && !successor.lastUsedAt
                ? await this.db
                      .update(sessions)
                      .set({ revokedAt: new Date() })
                      .where(
                          and(eq(sessions.id, successor.id), isNull(sessions.revokedAt), isNull(sessions.lastUsedAt))
                      )
                      .returning({ id: sessions.id })
                : [];
        if (claimed.length === 0) {
            this.log.warn(
                { userId: session.userId, familyId: session.familyId },
                "refresh token reuse detected; revoking session family"
            );
            await this.revokeFamily(session.userId, session.familyId);
            throw unauthorized("Session revoked");
        }
        const user = await this.sessionUser(session);
        const issued = await this.issue(user, session.familyId, meta);
        await this.db.update(sessions).set({ replacedBy: issued.sessionId }).where(eq(sessions.id, session.id));
        this.log.info(
            { userId: session.userId, familyId: session.familyId },
            "a rotated refresh token came back with its successor unused: the answer was lost, issued again"
        );
        return issued.result;
    }

    /** Ends one family, and the push registrations made on it (M8). */
    private async revokeFamily(userId: string, familyId: string): Promise<void> {
        await this.db
            .update(sessions)
            .set({ revokedAt: new Date() })
            .where(and(eq(sessions.familyId, familyId), isNull(sessions.revokedAt)));
        await forgetFamilyDevices(this.db, userId, familyId);
    }

    private async issue(
        user: UserRow,
        familyId: string,
        meta: SessionMeta
    ): Promise<{ result: IssuedSession; sessionId: string }> {
        const sessionId = uuidv7();
        const refreshToken = generateOpaqueToken();

        await this.db.insert(sessions).values({
            id: sessionId,
            userId: user.id,
            familyId,
            tokenHash: hashOpaqueToken(refreshToken),
            userAgent: meta.userAgent ?? null,
            ip: meta.ip ?? null,
            expiresAt: new Date(Date.now() + this.config.REFRESH_TOKEN_TTL * 1000)
        });

        const accessToken = await signAccessToken(this.config, {
            userId: user.id,
            role: user.role,
            familyId
        });

        return {
            sessionId,
            result: {
                accessToken,
                expiresIn: this.config.ACCESS_TOKEN_TTL,
                user: toUserDto(user),
                refreshToken
            }
        };
    }
}
