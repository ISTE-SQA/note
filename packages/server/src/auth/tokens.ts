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
/**
 * The render token's audience (ADR 0006). It is an access token in every other respect — same secret,
 * same issuer, same shape — because the headless browser that carries it runs the ordinary client:
 * it authenticates HTTP requests with a bearer header and the WebSocket with a hello frame, and both
 * of those verify a bearer here. Refusing it at verification would mean a second authentication path
 * to keep in step with this one, so the token is *accepted* here and *narrowed* by the guards that
 * read {@link AccessTokenClaims.scope}: the auth plugin, which allows it only on GETs naming its own
 * container, and the sync hub, which allows it only to subscribe to that container.
 */
const renderAudience = "render";

export interface AccessTokenClaims {
    userId: string;
    role: UserRole;
    /** Session family the token was minted for, so a revoked device can be traced in the logs. */
    familyId: string;
    /**
     * Present only on a render token: the single container this credential may address. Its absence
     * is what makes an ordinary session unrestricted, so nothing may default it to a value.
     */
    scope?: { containerId: string };
    /**
     * When the token stops being valid, in epoch milliseconds.
     *
     * HTTP never needs this — `jwtVerify` has already refused an expired token by the time a handler
     * runs. The WebSocket does, and that is the whole reason it is carried out of here: a socket is
     * authenticated once, in its first frame, and then lives for as long as the tab is open. Without
     * an expiry to hold it to, "the access token's lifetime is the revocation window" is true of
     * every request in the system except the one that stays open.
     */
    expiresAt: number;
}

export interface RenderTokenClaims {
    userId: string;
    role: UserRole;
    /** The container the render may read, and the only one. */
    containerId: string;
    /**
     * Not a session family — a render token belongs to no device. It names the export job the token
     * was minted for, which is what makes a line in the log traceable back to a request.
     */
    familyId: string;
}

let cachedKey: { secret: string; key: Uint8Array } | undefined;

function signingKey(config: Config): Uint8Array {
    if (cachedKey?.secret !== config.AUTH_SECRET) {
        cachedKey = { secret: config.AUTH_SECRET, key: createHash("sha256").update(config.AUTH_SECRET).digest() };
    }
    return cachedKey.key;
}

/**
 * What signing an access token needs, which is strictly less than what verifying one produces:
 * `expiresAt` is derived from `ACCESS_TOKEN_TTL` at signing time and only becomes a *claim* on the
 * way back out.
 */
export type AccessTokenInput = Omit<AccessTokenClaims, "expiresAt">;

/** Signs a short-lived HS256 access token for one session family. */
export async function signAccessToken(config: Config, claims: AccessTokenInput): Promise<string> {
    return new SignJWT({ role: claims.role, fam: claims.familyId })
        .setProtectedHeader({ alg: "HS256", typ: "JWT" })
        .setSubject(claims.userId)
        .setIssuer(issuer)
        .setAudience(audience)
        .setIssuedAt()
        .setExpirationTime(`${config.ACCESS_TOKEN_TTL}s`)
        .sign(signingKey(config));
}

/**
 * The credential the render service drives its headless browser with (D13, ADR 0006). Minted only
 * after the requester's `view` permission on `containerId` has been checked, and short-lived: it is a
 * bearer token sitting in a process whose whole job is to execute plugin code against remote content.
 *
 * It does not widen anything. The principal it produces is still the user who asked for the export,
 * and `AclService.require` runs against that user exactly as it does for their browser.
 */
export async function signRenderToken(config: Config, claims: RenderTokenClaims): Promise<string> {
    return new SignJWT({ role: claims.role, fam: claims.familyId, cid: claims.containerId })
        .setProtectedHeader({ alg: "HS256", typ: "JWT" })
        .setSubject(claims.userId)
        .setIssuer(issuer)
        .setAudience(renderAudience)
        .setIssuedAt()
        .setExpirationTime(`${config.EXPORT_TOKEN_TTL}s`)
        .sign(signingKey(config));
}

/** Verifies an access (or render) token and returns its claims; throws `unauthorized` when it is not good. */
export async function verifyAccessToken(config: Config, token: string): Promise<AccessTokenClaims> {
    let payload: JWTPayload;
    try {
        ({ payload } = await jwtVerify(token, signingKey(config), {
            issuer,
            // Both audiences, for the reason given at {@link renderAudience}: one verifier, two kinds
            // of session, and the difference is carried in the claims rather than in a second path.
            audience: [audience, renderAudience],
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

    // `jwtVerify` has already refused anything past its expiry, so `exp` is in the future here. It is
    // carried on the principal for the one caller that authenticates once and then keeps the
    // credential: the WebSocket gateway.
    const expiresAt = typeof payload.exp === "number" ? payload.exp * 1000 : 0;

    const audiences = typeof payload.aud === "string" ? [payload.aud] : (payload.aud ?? []);
    if (audiences.includes(renderAudience)) {
        // A render token with no container claim would be an unrestricted session with a different
        // audience — the one shape of this credential that must never be accepted.
        if (typeof payload.cid !== "string") {
            throw unauthorized("Malformed render token");
        }
        return { userId, role, familyId, expiresAt, scope: { containerId: payload.cid } };
    }
    return { userId, role, familyId, expiresAt };
}

/** 32 bytes of CSPRNG output, base64url. Never stored; only its hash is. */
export function generateOpaqueToken(): string {
    return randomBytes(32).toString("base64url");
}

/** The SHA-256 hex digest an opaque token is stored and looked up by. */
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
