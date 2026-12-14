import type { IncomingMessage, ServerResponse } from "node:http";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { URL } from "node:url";
import { isOfflineToken, offlineTokenPrefix } from "../session.js";
import { answerJson, offlineError } from "./answers.js";
import type { OriginContext } from "./context.js";

/**
 * The session as this process holds it (ADR 0002, 0045): who is signed in, learnt from the answers
 * that prove it; the bearer the window last used; whether a request carries the session the copy
 * belongs to; and the session continued with no server, or ahead of one.
 *
 * A module of its own because the refresh cookie never reaches the window — this process is where
 * the session lives — and every rule about when this machine may vouch for it is in one place.
 */

/**
 * How long a session stays usable with no server to prove it against (ADR 0045).
 *
 * The number is the whole of the decision, so here is the reasoning. Online, this app signs itself
 * in on every launch out of a refresh token the operating system is holding — nobody is asked for
 * anything, and that has always been true. An offline grace period therefore grants no access that
 * being online does not grant instantly; refusing one only means the *one* situation the local copy
 * exists for — "the university server is down for days" — is the situation in which the app shows a
 * sign-in screen it cannot possibly answer, in front of a complete copy of the person's work.
 *
 * Fourteen days is comfortably inside the server's own 30-day `REFRESH_TOKEN_TTL`, so the app stops
 * trusting the session before the credential it holds has expired anyway, and long enough that an
 * outage measured in days never reaches it.
 */
const offlineSessionFor = 14 * 24 * 60 * 60 * 1000;

/**
 * How long the shell is told an offline session lasts, in seconds.
 *
 * Short on purpose. The client refreshes at 80% of it, so this is also how often the app asks the
 * server whether it is back — and the moment one answers, the placeholder is replaced by a real
 * session. Any request the page makes to a server that has returned answers 401 and refreshes
 * immediately, so in practice this is the ceiling on recovery, not the usual case.
 */
const offlineSessionSeconds = 300;

/**
 * The two path prefixes the platform's navigation cookies are scoped to: blob reads (ADR 0005) and
 * desktop releases (ADR 0101). Nothing else is ever fetched by the browser as a navigation, and
 * widening this would mean handing the session to requests the page meant to make without one.
 */
export function navigable(url: URL): boolean {
    return url.pathname.startsWith("/api/blobs/") || url.pathname.startsWith("/api/desktop/");
}

/**
 * The routes that answer with a whole session, and so with the user it belongs to.
 *
 * Every one of them is a route the server sets the refresh cookie on, which is the same set this
 * proxy already sends the cookie to — a session is minted, renewed or created by exactly these.
 */
export function sessionAnswer(url: URL): boolean {
    return (
        url.pathname === "/api/auth/refresh" ||
        url.pathname === "/api/auth/login" ||
        url.pathname === "/api/auth/invites/redeem" ||
        url.pathname === "/api/auth/passkeys/login"
    );
}

/** Takes the signed-in user out of a session answer into the session file; a body that is not JSON is left. */
export function learnUser(ctx: OriginContext, body: Buffer): void {
    try {
        ctx.options.session.rememberUser((JSON.parse(body.toString("utf8")) as { user?: unknown }).user);
    } catch {
        // A session answer that is not JSON is the server's business, not this proxy's.
    }
}

/**
 * Keeps the bearer an `authorization` header carries as {@link OriginContext.bearer} — never one
 * this process invented.
 */
export function rememberBearer(ctx: OriginContext, header: string | null): void {
    if (!header?.startsWith("Bearer ")) {
        return;
    }
    const token = header.slice("Bearer ".length);
    // The one this process handed the window while there was no server. Sending it upstream
    // would be authenticating with a string we invented; the updater reads an absent bearer as
    // "not signed in yet", which is exactly the right reading here.
    if (isOfflineToken(token)) {
        return;
    }
    ctx.bearer = token;
}

/**
 * Whether a read carries **the session this copy belongs to** — the only one it may answer for
 * without asking (ADR 0135).
 *
 * Not a security boundary: that is the launch secret, and anything past it is this app's own
 * window. It is about being right. The copy holds what the signed-in account may read, so a
 * credential for somebody else, an expired one, or one that is not a credential at all is the
 * server's to answer — with the 401 that signs a window out, which an answer from here would have
 * hidden for ever. Read locally, without verifying: this process holds no key to verify with, and
 * the server checks every token it is sent anyway.
 */
export function carriesThisSession(ctx: OriginContext, request: IncomingMessage): boolean {
    const header = request.headers.authorization;
    if (typeof header !== "string" || !header.startsWith("Bearer ")) {
        return false;
    }
    const token = header.slice("Bearer ".length);
    // Invented here while there was no server (ADR 0002), for this very session — and only one this
    // process did invent, while the session it stands for is still held (2026-12-14, M11).
    if (isOfflineToken(token)) {
        return mintedHere(ctx, token);
    }
    const owner = ctx.options.session.user()?.id;
    const payload = token.split(".")[1];
    if (!owner || !payload) {
        return false;
    }
    try {
        const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
            sub?: unknown;
            exp?: unknown;
            aud?: unknown;
        };
        const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
        return (
            claims.sub === owner &&
            typeof claims.exp === "number" &&
            claims.exp * 1000 > Date.now() &&
            // A render token is scoped to one container, and the copy is everything (ADR 0006).
            !audiences.includes("render")
        );
    } catch {
        return false;
    }
}

/**
 * The session this machine remembers, handed over without a server (ADR 0042) — or ahead of one
 * (ADR 0002).
 *
 * `early` is the second case: the window has just opened and is asking to be let in, and the real
 * refresh is a round trip away on a connection that may be dreadful. Answering it from here puts
 * the app on screen at once, **behaving exactly as it does offline**, and the shell asks for the
 * real session behind it. So an early call must not produce the 401: a machine with nothing to
 * continue simply falls through and waits for the server, as it always did.
 *
 * The session the shell asks for at launch, answered by this process because nothing else can.
 *
 * The shell trades a cookie it cannot see for a session on every cold load, and with no server
 * that exchange fails — which the client reads, correctly for a browser, as being signed out. In
 * a browser that is the end of it. Here it is wrong twice over: the refresh token is in the
 * keyring, the person's work is in the local copy, and the sign-in form that appears in front of
 * both is the one thing that cannot be completed without the server that is missing.
 *
 * So: a session made here, from what this process already knows, for as long as
 * {@link offlineSessionFor}. The access token is a placeholder — nothing offline reads a bearer,
 * because the copy answers by path and this origin is guarded by the launch secret instead — and
 * it is prefixed so that nothing in this process mistakes it for a credential.
 *
 * Not offered, and each refusal is the honest answer to a different question: no refresh token
 * means there is no session to continue; no remembered user means this installation has never
 * completed one; and a session last proven longer ago than the grace period is one this app
 * should stop vouching for on its own.
 *
 * Returns whether it answered, so the early caller can fall through.
 */
export function answerRefreshOffline(ctx: OriginContext, response: ServerResponse, early = false): boolean {
    const session = ctx.options.session;
    const user = session.user();
    const proven = session.provenAt();
    if (!session.refreshCookie() || !user || proven === undefined || Date.now() - proven > offlineSessionFor) {
        if (early) {
            return false;
        }
        answerJson(
            ctx,
            response,
            401,
            offlineError("This machine cannot reach the server, and has no session it can continue.", {
                copyable: false
            })
        );
        return true;
    }
    ctx.options.log.info(
        { proven: new Date(proven).toISOString(), early },
        early
            ? "let the window in on the session this machine remembers, ahead of the server"
            : "continued the session with no server"
    );
    answerJson(ctx, response, 200, {
        accessToken: mintOfflineToken(ctx),
        expiresIn: offlineSessionSeconds,
        user
    });
    return true;
}

/** The length of an offline token's nonce and of the part of its MAC that is kept, in bytes. */
const offlineTokenPart = 16;

/** The MAC of an offline token's nonce under this launch's key ({@link OriginContext.offlineKey}). */
function offlineMac(ctx: OriginContext, nonce: Buffer): Buffer {
    return createHmac("sha256", ctx.offlineKey).update(nonce).digest().subarray(0, offlineTokenPart);
}

/**
 * A placeholder access token for the session this machine remembers: the offline prefix, then a
 * random nonce and its MAC under {@link OriginContext.offlineKey}, so that {@link mintedHere} can tell
 * one this process handed out from one somebody wrote (2026-12-14, M11). Still not a credential: it
 * never leaves this machine.
 */
function mintOfflineToken(ctx: OriginContext): string {
    const nonce = randomBytes(offlineTokenPart);
    return `${offlineTokenPrefix}${Buffer.concat([nonce, offlineMac(ctx, nonce)]).toString("base64url")}`;
}

/**
 * Whether an offline token is one this process minted, under the key it holds now, while a session
 * is still held (2026-12-14, M11).
 *
 * The prefix alone used to be enough, so `Bearer note-offline.x` read the whole copy and queued
 * writes as the account — with no session at all, after a sign-out or a revoke. The key is made per
 * launch and made again when the session ends (`LocalOrigin`), so a token outlives neither the process
 * nor the session it was minted for; and a token is refused while no refresh cookie is held, which is
 * the state a sign-out or a refused refresh leaves behind. A launch with no network and a remembered
 * session still mints and is still let in: that is the refresh cookie being held (ADR 0042).
 */
export function mintedHere(ctx: OriginContext, token: string): boolean {
    if (!isOfflineToken(token) || !ctx.options.session.signedIn()) {
        return false;
    }
    const raw = Buffer.from(token.slice(offlineTokenPrefix.length), "base64url");
    if (raw.length !== offlineTokenPart * 2) {
        return false;
    }
    return timingSafeEqual(raw.subarray(offlineTokenPart), offlineMac(ctx, raw.subarray(0, offlineTokenPart)));
}
