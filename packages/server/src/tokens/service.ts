import {
    scopeNeedsAdmin,
    tokenScopes,
    type ApiToken,
    type CreateTokenRequest,
    type CreatedToken,
    type TokenScope,
    type UserRole
} from "@note/protocol";
import { and, eq, lt, or } from "drizzle-orm";
import { SignJWT, jwtVerify } from "jose";
import { createHash, randomUUID } from "node:crypto";
import type { Config } from "../config.js";
import { apiTokens, users } from "../db/schema.js";
import type { Database } from "../db/index.js";
import { forbidden, notFound, unauthorized } from "../http/errors.js";
import type { AppError } from "../http/errors.js";
import type { Logger } from "../logger.js";

/**
 * Personal access tokens (ADR 0100): a credential for a script, minted by the person it belongs to.
 *
 * **Why this is not just `signAccessToken` with a longer expiry.** An access token *is* the session:
 * it can do everything its holder can do, and it is safe only because it lives for minutes in a
 * browser's memory. The moment such a thing is written into a file it has to become two other things
 * — narrow, so that losing it loses one capability rather than an account, and revocable, so that
 * losing it can be undone. Neither is a property a longer expiry could have given it.
 *
 * The token is a JWT so that the signature does the authentication, but it carries a `jti` naming a
 * row, and that row is consulted on every request. That is one indexed read added to the hot path of
 * a credential nobody uses in a hot path, in exchange for revocation that takes effect immediately.
 */

const issuer = "note";
/**
 * Its own audience, and the whole reason a personal token cannot be used as a session: `verifyAccessToken`
 * accepts `note-api` and `render`, so a token minted here is refused by every existing guard rather
 * than quietly accepted by them. It is only ever honoured where a scope is named.
 */
const audience = "note-token";

/** What the credential looks like in a shell. The prefix is how the guard knows to come here. */
export const apiTokenPrefix = "note_pat_";

export interface TokenPrincipal {
    userId: string;
    role: UserRole;
    tokenId: string;
    scopes: TokenScope[];
}

function signingKey(config: Config): Uint8Array {
    return createHash("sha256").update(config.AUTH_SECRET).digest();
}

function isKnownScope(value: string): value is TokenScope {
    return (tokenScopes as readonly string[]).includes(value);
}

function toApiToken(row: typeof apiTokens.$inferSelect): ApiToken {
    return {
        id: row.id,
        name: row.name,
        // Filtered, not trusted: a scope that no longer exists in the protocol authorises nothing, and
        // it should not appear in the list as though it did.
        scopes: row.scopes.filter(isKnownScope),
        createdAt: row.createdAt.toISOString(),
        lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
        expiresAt: row.expiresAt.toISOString(),
        revokedAt: row.revokedAt?.toISOString() ?? null
    };
}

/** Mints, lists, verifies and revokes personal access tokens (ADR 0100). */
export class ApiTokenService {
    /**
     * When each token was last seen, so `last_used_at` is a write per minute rather than per request.
     * Lost on restart, which costs one redundant update and nothing else.
     */
    private readonly touched = new Map<string, number>();

    constructor(
        private readonly db: Database,
        private readonly config: Config,
        private readonly log: Logger
    ) {}

    async list(userId: string): Promise<ApiToken[]> {
        const rows = await this.db.select().from(apiTokens).where(eq(apiTokens.userId, userId));
        return rows
            .map(toApiToken)
            .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
    }

    /**
     * Mints one, and returns the only copy of it that will ever exist.
     *
     * The role check is here rather than on the route because it is about the *scopes asked for*, not
     * about the endpoint: anybody may make a token, and only an administrator may make one that
     * publishes releases.
     */
    async create(userId: string, role: UserRole, request: CreateTokenRequest): Promise<CreatedToken> {
        const scopes = [...new Set(request.scopes)];
        const forbiddenScopes = scopes.filter((scope) => scopeNeedsAdmin(scope) && role !== "admin");
        if (forbiddenScopes.length > 0) {
            throw forbidden(`Only an administrator may hold ${forbiddenScopes.join(", ")}`);
        }

        const id = randomUUID();
        const expiresAt = new Date(Date.now() + request.expiresInDays * 86_400_000);

        const secret = await new SignJWT({ scopes })
            .setProtectedHeader({ alg: "HS256", typ: "JWT" })
            .setSubject(userId)
            .setIssuer(issuer)
            .setAudience(audience)
            .setJti(id)
            .setIssuedAt()
            .setExpirationTime(expiresAt)
            .sign(signingKey(this.config));

        const [row] = await this.db
            .insert(apiTokens)
            .values({ id, userId, name: request.name, scopes, expiresAt })
            .returning();

        this.log.info({ audit: "token.create", tokenId: id, userId, scopes }, "personal access token created");
        return { token: toApiToken(row!), secret: `${apiTokenPrefix}${secret}` };
    }

    /** Revoking is a write to the row, so it applies to a credential already in somebody's hands. */
    async revoke(userId: string, tokenId: string): Promise<void> {
        const [row] = await this.db
            .update(apiTokens)
            .set({ revokedAt: new Date() })
            .where(and(eq(apiTokens.id, tokenId), eq(apiTokens.userId, userId)))
            .returning();
        if (!row) {
            throw notFound("No such token");
        }
        this.log.info({ audit: "token.revoke", tokenId, userId }, "personal access token revoked");
    }

    /**
     * Turns a presented credential into a principal, or refuses it.
     *
     * **The role is read from the account, not from the token.** A token carries scopes and a subject
     * and deliberately no role: an administrator who is demoted has to stop being able to publish
     * releases, and a claim minted months ago cannot know that. The same read also refuses a token
     * whose account has been deleted, which the foreign key would eventually do and not yet.
     */
    async verify(presented: string): Promise<TokenPrincipal> {
        const raw = presented.slice(apiTokenPrefix.length);
        let payload;
        try {
            ({ payload } = await jwtVerify(raw, signingKey(this.config), {
                issuer,
                audience,
                algorithms: ["HS256"]
            }));
        } catch {
            throw unauthorized("Invalid or expired token");
        }

        const tokenId = payload.jti;
        const userId = payload.sub;
        if (typeof tokenId !== "string" || typeof userId !== "string") {
            throw unauthorized("Malformed token");
        }

        const [row] = await this.db
            .select({ token: apiTokens, role: users.role, disabledAt: users.disabledAt })
            .from(apiTokens)
            .innerJoin(users, eq(users.id, apiTokens.userId))
            .where(and(eq(apiTokens.id, tokenId), eq(apiTokens.userId, userId)));

        if (!row) {
            throw unauthorized("This token has been deleted");
        }
        // The account, not only the token. The role is re-read on every request here precisely
        // because it can change underneath a token that is still perfectly valid, and being switched
        // off is that same kind of change: disabling an account ends its sessions, and until this
        // line it left every token it holds answering for up to a year (audit M3). Refused rather
        // than revoked, so re-enabling the account brings its tokens back with it.
        if (row.disabledAt) {
            throw unauthorized("This account is disabled");
        }
        if (row.token.revokedAt) {
            throw unauthorized("This token has been revoked");
        }
        if (row.token.expiresAt.getTime() <= Date.now()) {
            throw unauthorized("This token has expired");
        }

        // The signature's scopes and the row's are both authoritative, so a scope has to be in both:
        // the claim cannot be widened without the secret, and the row cannot be widened at all.
        const claimed: string[] = Array.isArray(payload.scopes)
            ? (payload.scopes as unknown[]).filter((entry): entry is string => typeof entry === "string")
            : [];
        const scopes = claimed.filter(isKnownScope).filter((scope: TokenScope) => row.token.scopes.includes(scope));

        void this.touch(tokenId);
        return { userId, role: row.role, tokenId, scopes };
    }

    /** At most one write a minute per token. Failures are logged and never fail the request. */
    private async touch(tokenId: string): Promise<void> {
        const now = Date.now();
        const last = this.touched.get(tokenId) ?? 0;
        if (now - last < 60_000) {
            return;
        }
        this.touched.set(tokenId, now);
        try {
            await this.db
                .update(apiTokens)
                .set({ lastUsedAt: new Date(now) })
                .where(eq(apiTokens.id, tokenId));
        } catch (error) {
            this.log.warn({ err: error, tokenId }, "could not record a token's last use");
        }
    }

    /**
     * Drops rows nobody can present any more.
     *
     * A revoked or expired token is kept for a while on purpose — "revoked last Tuesday" is the answer
     * to a question somebody may still be asking — and swept once it is only clutter.
     */
    async sweep(olderThanDays = 30): Promise<number> {
        const cutoff = new Date(Date.now() - olderThanDays * 86_400_000);
        const rows = await this.db
            .delete(apiTokens)
            .where(or(lt(apiTokens.expiresAt, cutoff), lt(apiTokens.revokedAt, cutoff)))
            .returning({ id: apiTokens.id });
        return rows.length;
    }
}

/** Thrown as a 403 by the scope guard, so a script is told which scope it is missing by name. */
export function missingScope(scope: TokenScope): AppError {
    return forbidden(`This token does not carry the ${scope} scope`);
}
