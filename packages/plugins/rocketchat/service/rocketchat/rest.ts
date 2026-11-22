/**
 * The authenticated door to one RocketChat server: sign-in, the session shared by every source for the
 * same account, and the request every REST call goes through, rate limits waited out.
 *
 * A module of its own because it is the one place a credential is handled and a session is kept, and
 * everything `RocketChatSource` asks goes through it without knowing either.
 */
import type { ChatAccountSettings } from "../source.js";
import { missingCredential } from "../source.js";
import { assertAllowedHost, readUpTo } from "@note/plugin-sdk-server";
import { createHash } from "node:crypto";
import { limited } from "./rate-limit.js";

/**
 * `ROCKETCHAT_ALLOWED_HOSTS` — the chat servers this instance may reach, comma-separated, a leading
 * `.` meaning "and its subdomains". Empty allows any host, which is the default.
 *
 * The address comes from a container's configuration, so any approved account chooses it, and an
 * internal RocketChat is a perfectly ordinary thing to mirror — which is why this is an operator's
 * allowlist rather than a rule about private addresses. See `assertAllowedHost`.
 */
export const allowedHosts = (process.env.ROCKETCHAT_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

interface LoginResult {
    /**
     * `me` is the account that just signed in. It is read for its username alone, and it is the
     * reason `RocketChatSource.whoami` (rocketchat.ts) costs no request: RocketChat returns the whole profile
     * with the session, by both methods, so asking who we are afterwards would be asking twice.
     */
    data?: { userId?: string; authToken?: string; me?: { username?: string } };
}

/**
 * A response's body, or `"too-big"` once it passes `max` — read as a stream and abandoned there, so a
 * "picture" that is a video does not land in memory first.
 */
export async function readCapped(response: Response, max: number): Promise<Uint8Array | "too-big"> {
    const declared = Number(response.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > max) {
        await response.body?.cancel().catch(() => undefined); // best-effort: a body nobody reads
        return "too-big";
    }
    if (!response.body) {
        return new Uint8Array(await response.arrayBuffer());
    }
    return (await readUpTo(response.body.getReader(), max)) ?? "too-big";
}

/**
 * One account's authenticated requests to its server, under the session {@link sessions} shares
 * between every source for that account.
 */
/** A RocketChat answer that was not a success: the status it carried, for callers that tell them apart. */
export class RocketChatRefusal extends Error {
    constructor(
        readonly status: number,
        path: string
    ) {
        super(`RocketChat answered ${status} for ${path.split("?")[0]}`);
        this.name = "RocketChatRefusal";
    }
}

export class RocketChatRest {
    /**
     * Which session in {@link sessions} is this account's — the account itself, never the credential,
     * so nothing secret is ever a map key or lands in a message built from one.
     */
    private readonly account: string;

    constructor(private readonly settings: ChatAccountSettings) {
        this.account = accountKey(settings);
    }

    /**
     * Trades the stored credential for the pair of headers every other call carries.
     *
     * Both methods go through `/api/v1/login`, which is deliberate: a personal access token is not a
     * session, and RocketChat's own way of turning one into a session is the `resume` field of this
     * same endpoint. Doing it here rather than sending the token as `X-Auth-Token` directly is what
     * saves the account dialog from also asking for a user id, which nobody knows by heart — the
     * answer comes back in the login's own payload.
     *
     * **The session it finds is the one every other source for this account is using**, which is the
     * whole of why this is not one line. See {@link sessions}.
     */
    async login(): Promise<Session> {
        const open = sessions.get(this.account);
        if (open) {
            return open;
        }
        // Shared while it is in flight and dropped either way once it settles: concurrent first calls
        // must wait on one login rather than each starting their own, and a failed login must not be
        // the answer every later call goes on waiting for.
        let flight = signingIn.get(this.account);
        if (!flight) {
            flight = this.authenticate().finally(() => {
                signingIn.delete(this.account);
            });
            signingIn.set(this.account, flight);
        }
        return flight;
    }

    private async authenticate(): Promise<Session> {
        // The same check the mirror makes before it even connects, so that the two cannot drift into
        // disagreeing about what a configured account is.
        const missing = missingCredential(this.settings);
        if (missing) {
            throw new Error(`this server cannot sign in: ${missing}`);
        }
        const credential =
            this.settings.auth === "token"
                ? { resume: this.settings.token }
                : { user: this.settings.username, password: this.settings.password };
        // Before the credential goes anywhere: this request carries a username and password, or a
        // personal access token, to whatever address the container names.
        assertAllowedHost(this.settings.url, allowedHosts);
        // Through the same limiter as everything else. `/api/v1/login` is an endpoint like any other
        // and RocketChat counts it like any other, but it is the one call that cannot go through
        // `request` — `request` begins by awaiting this. Keyed by server with no account in it,
        // because the limiter cannot key an unauthenticated call by the account it is about to
        // become: every account signing in to one server spends one budget, which is also how the
        // server sees it from behind a single pod address.
        const response = await limited(`${this.settings.url}||api/v1/login`, () =>
            fetch(`${this.settings.url}/api/v1/login`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(credential),
                signal: AbortSignal.timeout(15_000)
            })
        );
        if (!response.ok) {
            // 401 is the credential, whichever kind it is, and saying which kind was tried is the
            // difference between checking a password and checking a token that was revoked. A 429 is
            // not about the credential at all, and saying it was sent an afternoon into checking a
            // personal access token that had been fine all along.
            throw new Error(
                response.status === 429
                    ? `RocketChat is rate-limiting sign-in for ${this.describe()} (429)`
                    : this.settings.auth === "token"
                      ? `RocketChat refused the personal access token (${response.status})`
                      : `RocketChat refused the login for ${this.settings.username} (${response.status})`
            );
        }
        const result = (await response.json()) as LoginResult;
        if (!result.data?.authToken || !result.data.userId) {
            throw new Error("RocketChat accepted the login and returned no token");
        }
        const session: Session = {
            userId: result.data.userId,
            token: result.data.authToken,
            // The settings' username as the fallback, which a password account always has and a token
            // account never does — an older server that answers without `me` costs the latter the two
            // gestures that need to know whose messages are whose, and nothing more.
            username: result.data.me?.username ?? this.settings.username
        };
        sessions.set(this.account, session);
        return session;
    }

    /** This account as a log line may name it: the server, and a username only if there is one. */
    private describe(): string {
        return this.settings.username ? `${this.settings.username} on ${this.settings.url}` : this.settings.url;
    }

    /**
     * One authenticated request, **waiting out RocketChat's rate limiter rather than failing on it**.
     *
     * RocketChat limits every REST endpoint per account, and out of the box that is ten calls a minute
     * each. A mirror pass asks `chat.syncMessages` once per opened room, so an account with a dozen
     * rooms open hit a 429 in the middle of every pass — and since sending a message ran a pass to read
     * itself back, sending failed too, having already sent. The server says when the window reopens
     * (`X-RateLimit-Reset`); this waits for it, and waits *before* a call it already knows would be
     * refused (`X-RateLimit-Remaining: 0`) rather than spending one to find out.
     *
     * Bounded twice: no single wait is longer than a minute, and a 429 is retried twice, so a server
     * that keeps refusing surfaces as the error it is.
     */
    async request(path: string, init: RequestInit = {}, timeoutMs = 30_000): Promise<Response> {
        const auth = await this.login();
        const key = `${this.settings.url}|${auth.userId}|${path.split("?")[0]}`;
        const response = await limited(key, () =>
            fetch(`${this.settings.url}/${path}`, {
                ...init,
                headers: {
                    "X-Auth-Token": auth.token,
                    "X-User-Id": auth.userId,
                    ...init.headers
                },
                signal: AbortSignal.timeout(timeoutMs)
            })
        );
        if (response.status === 401) {
            // The session expired or was revoked on the server. Forgetting it — for every source on
            // this account, not just this one — means the next call signs in again rather than the
            // whole service failing forever on a token that is no longer one. This is what makes
            // sharing a session safe: revocation costs one refused call, not a restart.
            sessions.delete(this.account);
        }
        return response;
    }

    /** {@link call}, with the answer read only up to `max` bytes and not turned into a string past it. */
    async callCapped<T>(path: string, max: number): Promise<T | "too-big"> {
        const response = await this.request(`api/v1/${path}`);
        if (!response.ok) {
            await response.body?.cancel().catch(() => undefined); // best-effort: a body nobody reads
            throw new RocketChatRefusal(response.status, path);
        }
        const bytes = await readCapped(response, max);
        return bytes === "too-big" ? bytes : (JSON.parse(new TextDecoder().decode(bytes)) as T);
    }

    /** One `api/v1` call whose answer is JSON; a refusal throws, naming the status and the endpoint. */
    async call<T>(path: string, init: RequestInit = {}): Promise<T> {
        const response = await this.request(`api/v1/${path}`, {
            ...init,
            headers: { ...(init.body ? { "content-type": "application/json" } : {}), ...init.headers }
        });
        if (!response.ok) {
            throw new RocketChatRefusal(response.status, path);
        }
        return (await response.json()) as T;
    }
}

/** A signed-in account: what `/api/v1/login` hands back, and what every call after it carries. */
export interface Session {
    userId: string;
    token: string;
    username: string;
}

/**
 * The open session for each account, and the sign-in currently buying one.
 *
 * **Module-wide, for the same reason `allowedAt` (rate-limit.ts) is.** A `RocketChatSource` lives for one
 * action — the mirror builds one per room it reads, and every RPC action builds one and closes it in
 * a `finally` — but the account on the other end is one account, and RocketChat counts its sign-ins
 * per minute whoever asked. Per-instance, the in-flight dedupe below deduplicated nothing across
 * instances: realtime coalesces per room, so a quiet minute in which 28 rooms each said something
 * was 28 sources, 28 sign-ins and a 429 by the eleventh.
 *
 * Keyed by {@link accountKey} — the server and the account, never the credential.
 */
const sessions = new Map<string, Session>();
const signingIn = new Map<string, Promise<Session>>();

/**
 * Which account a session belongs to: the server, the method, and the name or the token's shape.
 *
 * The credential is **hashed, not included**. A token account has no username to be told apart by, so
 * something derived from the token has to be in the key or two accounts on one server would share a
 * session; a digest distinguishes them without a secret ever becoming a map key, appearing in a heap
 * dump beside the map, or riding along in a message built by interpolating one.
 *
 * Rotating a credential therefore lands on a different key, which is the behaviour to want: the new
 * one signs in rather than inheriting the session the old one opened.
 */
function accountKey(settings: ChatAccountSettings): string {
    const secret = settings.auth === "token" ? settings.token : settings.password;
    const digest = createHash("sha256").update(secret).digest("hex").slice(0, 16);
    return `${settings.url}|${settings.auth}|${settings.username}|${digest}`;
}
