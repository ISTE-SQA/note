import { z } from "zod";

/**
 * Personal access tokens: a credential a person can put in a script (ADR 0100).
 *
 * The session credentials in `auth.ts` are for a browser — an access token that lives in memory for
 * minutes and a refresh cookie the browser is trusted to hold. Neither can be pasted into a shell,
 * and that is deliberate: they are short-lived precisely because nothing writes them down. A release
 * upload runs from somebody's laptop against an instance, so it needs the opposite properties — long
 * lived, written down, and therefore **narrow** and **revocable**.
 *
 * Narrow is the scope list below. Revocable is why the token is a JWT with a `jti` that names a row:
 * a stateless JWT cannot be withdrawn before it expires, which is an unacceptable property for a
 * credential whose whole purpose is to sit in a file somewhere for months.
 */

/**
 * What a token may do. There is no scope for "everything", and there never should be — a credential
 * that can do what the session can do is a session, and it should have been one.
 *
 * A scope is granted from the role its holder had **when the token was made**, and checked again on
 * every request: an administrator who is demoted does not keep a token that publishes releases.
 */
export const tokenScopes = ["releases:read", "releases:write"] as const;

export const tokenScopeSchema = z.enum(tokenScopes);
export type TokenScope = z.infer<typeof tokenScopeSchema>;

/** The scopes only an administrator may hold, and the only reason `role` is checked twice. */
export const adminOnlyScopes: readonly TokenScope[] = ["releases:write"];

/** Whether only an administrator may hold a token with this scope. */
export function scopeNeedsAdmin(scope: TokenScope): boolean {
    return adminOnlyScopes.includes(scope);
}

/** A token as it is listed. The credential itself is not here — see {@link createdTokenSchema}. */
export const apiTokenSchema = z.object({
    id: z.uuid(),
    /** What the person called it, so a list of six is a list of six distinguishable things. */
    name: z.string(),
    scopes: z.array(tokenScopeSchema),
    createdAt: z.iso.datetime(),
    /** Null for a token that has never been used, which is how a stale one is spotted. */
    lastUsedAt: z.iso.datetime().nullable(),
    /** Every token has one. A credential with no expiry is a credential nobody ever revisits. */
    expiresAt: z.iso.datetime(),
    revokedAt: z.iso.datetime().nullable()
});

export type ApiToken = z.infer<typeof apiTokenSchema>;

export const createTokenSchema = z.object({
    name: z.string().trim().min(1).max(100),
    scopes: z.array(tokenScopeSchema).min(1),
    /** How long it should live. Bounded at a year: "forever" is not on offer. */
    expiresInDays: z.number().int().min(1).max(365).default(90)
});

export type CreateTokenRequest = z.infer<typeof createTokenSchema>;

/**
 * The one and only time the token itself is returned.
 *
 * It is not stored anywhere it could be read back — only the row that lets it be revoked is kept —
 * so a person who loses it makes another one. The same rule the rest of the industry settled on, for
 * the same reason: a credential a server can show you twice is a credential a server can leak.
 */
export const createdTokenSchema = z.object({
    token: apiTokenSchema,
    /** `note_pat_` followed by the signed JWT. */
    secret: z.string()
});

export type CreatedToken = z.infer<typeof createdTokenSchema>;

export const apiTokenListSchema = z.object({ tokens: z.array(apiTokenSchema) });
export type ApiTokenList = z.infer<typeof apiTokenListSchema>;
