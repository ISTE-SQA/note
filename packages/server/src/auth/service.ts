import type {
    AdminUser,
    AdminUserUpdate,
    AuthResult,
    Invite,
    User,
    UserRole,
    UserSettings,
    UserSettingsUpdate
} from "@note/protocol";
import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import type { Config } from "../config.js";
import type { Database } from "../db/index.js";
import { identities, invites, sessions, users, type UserRow } from "../db/schema.js";
import { badRequest, conflict, forbidden, notFound, unauthorized } from "../http/errors.js";
import type { Logger } from "../logger.js";
import { fakeVerify, hashPassword, needsRehash, verifyPassword } from "./passwords.js";
import { generateOpaqueToken, hashOpaqueToken, signAccessToken } from "./tokens.js";
import { verifyTotp } from "./totp.js";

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

export function toAdminUserDto(row: UserRow): AdminUser {
    return { ...toUserDto(row), disabledAt: row.disabledAt?.toISOString() ?? null };
}

export function toUserDto(row: UserRow): User {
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
     * succeeds, and re-presenting an already-rotated token revokes the entire family: that can only
     * happen if the cookie was captured, so both the thief and the victim are logged out.
     */
    async refresh(refreshToken: string, meta: SessionMeta): Promise<IssuedSession> {
        const tokenHash = hashOpaqueToken(refreshToken);
        const [session] = await this.db.select().from(sessions).where(eq(sessions.tokenHash, tokenHash)).limit(1);

        if (!session) {
            throw unauthorized("Invalid session");
        }

        if (session.revokedAt) {
            this.log.warn(
                { userId: session.userId, familyId: session.familyId },
                "refresh token reuse detected; revoking session family"
            );
            await this.revokeFamily(session.familyId);
            throw unauthorized("Session revoked");
        }

        if (session.expiresAt.getTime() <= Date.now()) {
            throw unauthorized("Session expired");
        }

        const [user] = await this.db.select().from(users).where(eq(users.id, session.userId)).limit(1);
        if (!user) {
            throw unauthorized("Invalid session");
        }
        if (user.disabledAt) {
            await this.revokeFamily(session.familyId);
            throw forbidden("This account is disabled");
        }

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
            await this.revokeFamily(session.familyId);
        }
    }

    async logoutAll(userId: string, reason = "Session revoked"): Promise<void> {
        await this.db
            .update(sessions)
            .set({ revokedAt: new Date() })
            .where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt)));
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

    // --- administration (D15) ----------------------------------------------------------------------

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
        const deleted = await this.db
            .delete(sessions)
            .where(or(lt(sessions.expiresAt, new Date()), lt(sessions.revokedAt, cutoff)))
            .returning({ id: sessions.id });
        return deleted.length;
    }

    // --- internals --------------------------------------------------------------------------------

    private async revokeFamily(familyId: string): Promise<void> {
        await this.db
            .update(sessions)
            .set({ revokedAt: new Date() })
            .where(and(eq(sessions.familyId, familyId), isNull(sessions.revokedAt)));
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
