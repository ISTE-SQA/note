import type { UserRole } from "@note/protocol";
import { SignJWT, jwtVerify, type JWTPayload } from "jose";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Config } from "../config.js";
import { unauthorized } from "../http/errors.js";

/**
 * Two credentials, deliberately different in kind:
 *
 * - the **access token** is a short-lived signed JWT the client keeps in memory and sends as a bearer
 *   header (and in the WebSocket hello). It is stateless, so the hot path never touches the database.
 * - the **refresh token** is opaque random bytes in an httpOnly cookie, stored server-side as a hash.
 *   It is the only durable credential, and it is rotated on every use.
 *
 * Access tokens are intentionally not revocable. Their lifetime is the revocation window; anything
 * that must take effect immediately (disabling an account) is enforced at the session layer.
 */

const issuer = "note";
const audience = "note-api";

export interface AccessTokenClaims {
    userId: string;
    role: UserRole;
    /** Session family the token was minted for, so a revoked device can be traced in the logs. */
    familyId: string;
}

let cachedKey: { secret: string; key: Uint8Array } | undefined;

function signingKey(config: Config): Uint8Array {
    if (cachedKey?.secret !== config.AUTH_SECRET) {
        cachedKey = { secret: config.AUTH_SECRET, key: createHash("sha256").update(config.AUTH_SECRET).digest() };
    }
    return cachedKey.key;
}

export async function signAccessToken(config: Config, claims: AccessTokenClaims): Promise<string> {
    return new SignJWT({ role: claims.role, fam: claims.familyId })
        .setProtectedHeader({ alg: "HS256", typ: "JWT" })
        .setSubject(claims.userId)
        .setIssuer(issuer)
        .setAudience(audience)
        .setIssuedAt()
        .setExpirationTime(`${config.ACCESS_TOKEN_TTL}s`)
        .sign(signingKey(config));
}

export async function verifyAccessToken(config: Config, token: string): Promise<AccessTokenClaims> {
    let payload: JWTPayload;
    try {
        ({ payload } = await jwtVerify(token, signingKey(config), {
            issuer,
            audience,
            algorithms: ["HS256"]
        }));
    } catch {
        throw unauthorized("Invalid or expired access token");
    }

    const userId = payload.sub;
    const role = payload.role;
    const familyId = payload.fam;
    if (typeof userId !== "string" || (role !== "admin" && role !== "member") || typeof familyId !== "string") {
        throw unauthorized("Malformed access token");
    }
    return { userId, role, familyId };
}

/** 32 bytes of CSPRNG output, base64url. Never stored; only its hash is. */
export function generateOpaqueToken(): string {
    return randomBytes(32).toString("base64url");
}

export function hashOpaqueToken(token: string): string {
    return createHash("sha256").update(token).digest("hex");
}

/** Constant-time comparison for the rare places a hash is compared in application code. */
export function constantTimeEquals(a: string, b: string): boolean {
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    if (left.length !== right.length) {
        return false;
    }
    return timingSafeEqual(left, right);
}
