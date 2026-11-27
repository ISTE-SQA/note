/**
 * The session and the transport under the API client: the access token and its refresh, and the one
 * way a request goes out and an answer comes back — `fetch` to an origin, or a container operation over
 * the socket (ADR 0138).
 *
 * A module of its own because none of it is about any one endpoint. `ApiClient` in `@/lib/api` is the
 * catalogue of endpoints built on this, and each of them is a line or two over {@link ApiTransport.request}
 * or {@link ApiTransport.operate}.
 */
import type { ApiError, AuthResult, ErrorCode, SocketOp } from "@note/protocol";
import { isSocketRead, queryStrings, routes, url, type Query } from "@note/protocol";
import { Gate } from "@/lib/api/gate";
import { logger } from "@/lib/logger";
import { ref, type Ref } from "vue";

/**
 * The HTTP half of the client. The access token lives here, in memory only — never in localStorage,
 * where any script on the page (including, later, a misbehaving plugin) could read it. Durable login
 * is the httpOnly refresh cookie, which JavaScript cannot see at all.
 */

/**
 * A request that failed: the platform's error code and message, or a code of the client's own
 * (`network`, `totp_required`, `offline`) when the answer was not the platform's.
 */
/**
 * Whether a failed refresh is the server **refusing the session**: 401, or 403 from the platform (a
 * disabled account). Nothing else signs a person out — not the platform's own 429, and not a 4xx from a
 * captive portal, a proxy or the desktop app's origin restarting, which used to be read as a refusal and
 * sent a phone on a bad network to the sign-in page (2026-11-27).
 */
function refusedSession(error: unknown): boolean {
    return (
        error instanceof ApiRequestError &&
        (error.status === 401 || (error.status === 403 && error.code === "forbidden"))
    );
}

export class ApiRequestError extends Error {
    constructor(
        readonly code: ErrorCode | "network" | "totp_required" | "offline",
        message: string,
        readonly status: number,
        readonly details?: Record<string, string>,
        /**
         * Whether waiting could change this answer — set only by the desktop app, on `offline`.
         *
         * `true` means the copy is *meant* to hold this and does not yet, so finishing the copy or
         * reaching the server would make it work. `false` means it needs the server and no amount of
         * waiting offline will do. `undefined` means nobody said, which is every failure that did not
         * come from the local origin (see `store/offline.ts`, and `describeFailure` for the words).
         */
        readonly copyable?: boolean
    ) {
        super(message);
        this.name = "ApiRequestError";
    }
}

/** How an API client is wired into the shell: where it sends, who hears of a lost session, and the socket. */
export interface ApiClientOptions {
    baseUrl?: string;
    /** Called whenever the session ends involuntarily, so the shell can fall back to the login view. */
    onSessionLost?: () => void;
    /**
     * The socket, which carries every container operation (ADR 0138).
     *
     * Handed in rather than imported: `lib/connection` reaches for `api` to get a token, and a client
     * that imported it back would close a cycle for the sake of one call.
     *
     * **Absent means the HTTP route**, and that is a choice of transport, not a fallback: a desktop or
     * Android window sends its container operations to its own origin, which answers from the copy or
     * forwards them to the server over the app's socket; the unit tests have no socket at all. In a
     * browser it is always present, and a container operation never goes through `fetch`.
     *
     * Resolves with the operation's own status, JSON and entity tag — **a refusal resolves**. It
     * rejects with a `SocketRefusal` when the server ran nothing, and with a `SocketUnavailable` when
     * there was no answer to be had.
     */
    socket?: (
        op: SocketOp,
        call: {
            params?: Record<string, string> | undefined;
            query?: Record<string, string> | undefined;
            body?: unknown;
            ifNoneMatch?: string | undefined;
            idempotencyKey?: string | undefined;
        },
        signal: AbortSignal | undefined
    ) => Promise<{ status: number; body: unknown; etag?: string | undefined }>;
}

/** What one container operation sends: what its HTTP route would read from its path, query and body. */
interface Operate {
    params?: Record<string, string>;
    query?: Query;
    body?: unknown;
    signal?: AbortSignal | undefined;
    /** See {@link RequestOptions.background}. Only the HTTP path to an app's copy reads it. */
    background?: boolean;
}

/**
 * How many read answers a tab keeps to ask "has this changed?" with (ADR 0216).
 *
 * The browser's HTTP cache did this for every `GET` and does nothing for a socket, so the shell keeps
 * its own: a room switched back to, a level expanded again, is a `304` and no body. Bounded by count,
 * least recently used first out; the bodies are what a view already drew, held a little longer.
 */
const heldAnswers = 100;

/** A socket's answer as the `Response` the same HTTP call would have had: no body for a 204 or none sent. */
function answerResponse(answer: { status: number; body: unknown }): Response {
    return new Response(answer.status === 204 || answer.body === undefined ? null : JSON.stringify(answer.body), {
        status: answer.status,
        headers: answer.body === undefined ? {} : { "content-type": "application/json" }
    });
}

/** The HTTP status a socket refusal stands for — what the identical HTTP call would have answered. */
function statusOfRefusal(code: string): number {
    switch (code) {
        case "bad_request":
            return 400;
        case "unauthorized":
            return 401;
        case "forbidden":
            return 403;
        case "rate_limited":
            return 429;
        default:
            return 503;
    }
}

interface RequestOptions {
    method?: string;
    body?: unknown;
    /** Set for the refresh call itself, which must not recurse into refreshing. */
    skipAuth?: boolean;
    signal?: AbortSignal;
    /**
     * Lets the request outlive the page (fetch's own flag). The layout store sets it for the save it
     * flushes while the tab is closing — without it the browser cancels the request as it unloads, and
     * the last thing the user did before leaving is the one thing that does not survive the reload.
     */
    keepalive?: boolean;
    /** Asks the desktop app for the session it remembers, ahead of the server (ADR 0002). */
    copyFirst?: boolean;
    /**
     * Housekeeping nobody is looking at (2026-11-21): the desktop or Android app's copy queues its
     * statements behind the reads somebody is waiting on (`x-note-priority`, `request-cost.ts`).
     */
    background?: boolean;
}

/** How long a read waits for its answer to start before it is asked again. See `ApiClient.send`. */
const readFirstByteMs = 30_000;

/**
 * How long a request holding an expired token waits for the refresh before going anyway. See
 * `ApiClient.refreshIfDue`. A POST has no first-byte deadline, and a silent network must not hold
 * every read behind one.
 */
const refreshAheadMs = 5_000;

/**
 * Either signal, as one. `AbortSignal.any` where the engine has it (Chrome 116, Safari 17.4), and by
 * hand where it does not — an Android WebView that has not been updated is exactly the device on a
 * slow connection this deadline is for.
 */
function eitherSignal(first: AbortSignal, second: AbortSignal): AbortSignal {
    if (typeof AbortSignal.any === "function") {
        return AbortSignal.any([first, second]);
    }
    const both = new AbortController();
    for (const signal of [first, second]) {
        if (signal.aborted) {
            both.abort(signal.reason);
            break;
        }
        signal.addEventListener("abort", () => both.abort(signal.reason), { once: true });
    }
    return both.signal;
}

/**
 * Whether the last answer came from this machine rather than from the server (ADR 0041).
 *
 * The desktop app marks anything it answered out of its local copy, and the shell has one place to
 * notice: here, where every answer passes. It is a ref rather than a return value because it is not
 * about one request — it is the state the whole window is in, and the things that show it (the search
 * results, a badge) are nowhere near the call that discovered it.
 *
 * Always false in a browser, where nothing sets the header.
 */
export const answeringOffline: Ref<boolean> = ref(false);

/**
 * The session and transport half of `ApiClient`: holds the token, refreshes it, and sends every request
 * and container operation the endpoints make. `ApiClient` extends it with the endpoints themselves.
 */
export class ApiTransport {
    private accessToken: string | undefined;
    /** When to refresh: a little before {@link ApiTransport.validUntil}. */
    private expiresAt = 0;
    /** When the token itself stops being accepted, by the server and by the desktop app's copy. */
    private validUntil = 0;
    /** Told when {@link ApiTransport.setSession} adopts a different token. See `onTokenChanged`. */
    private readonly tokenListeners = new Set<(token: string) => void>();
    /** Whether the session in hand came from an offline answer. See {@link ApiTransport.sessionIsOffline}. */
    private offlineSession = false;
    /** In-flight refresh, shared by every caller that needs one — never two refreshes at once. */
    private refreshInFlight: Promise<AuthResult | undefined> | undefined;
    /** Read answers by operation and arguments, with their entity tags. See {@link heldAnswers}. */
    private readonly answers = new Map<string, { etag: string; body: unknown }>();

    constructor(private readonly options: ApiClientOptions = {}) {}

    /**
     * Reads the one header the desktop app adds. A `204` and an error both carry it, so this is done
     * on the response rather than on the parsed body.
     */
    private noteOfflineness(response: Response): void {
        answeringOffline.value = response.headers.get("x-note-offline") === "1";
    }

    private get baseUrl(): string {
        return this.options.baseUrl ?? "";
    }

    get token(): string | undefined {
        return this.accessToken;
    }

    /**
     * Told when this client starts holding a **different** access token.
     *
     * The socket needs it, and cannot ask. In a browser that is invisible — a refresh happens on the
     * same origin as the socket and the server prompts with `reauthRequired` when it wants a fresh
     * one. In the desktop app the socket ends in the main process, which has no credential of its own
     * and takes whatever a window last said hello with: so a token this client refreshes in the
     * ordinary course of an HTTP request is one the app is still not holding, and the only thing that
     * ever told it was a prompt from a server it is trying to reach. See `connection.ts`.
     */
    onTokenChanged(listener: (token: string) => void): () => void {
        this.tokenListeners.add(listener);
        return () => this.tokenListeners.delete(listener);
    }

    /**
     * Whether the session in hand was minted by the desktop app rather than issued by a server.
     *
     * An app with no server continues the session itself (`answerRefreshOffline`), which is what lets
     * a window open and read the copy — but the token is a placeholder no server has ever seen, and
     * the app will not dial with it. Nothing replaces it on its own: an access token is swapped when a
     * request is refused, and offline nothing refuses. So this is the flag that says the credential is
     * a stand-in, and `state/probe.ts` is what acts on it the moment there is a server to ask.
     *
     * Read from the answer that carried the session, which is `x-note-offline` on the response the
     * app wrote — the same header everything else here reads offlineness from.
     */
    get sessionIsOffline(): boolean {
        return this.offlineSession;
    }

    setSession(result: AuthResult): void {
        const changed = result.accessToken !== this.accessToken;
        this.accessToken = result.accessToken;
        this.offlineSession = answeringOffline.value;
        // Refresh a little early, so a request never races the expiry it was checked against.
        this.expiresAt = Date.now() + result.expiresIn * 1000 * 0.8;
        this.validUntil = Date.now() + result.expiresIn * 1000;
        if (!changed) {
            return;
        }
        for (const listener of this.tokenListeners) {
            try {
                listener(result.accessToken);
            } catch (error) {
                logger.warn("a token listener threw", error);
            }
        }
    }

    clearSession(): void {
        this.accessToken = undefined;
        this.expiresAt = 0;
        this.validUntil = 0;
        // What one account was answered is not the next one's to be shown.
        this.answers.clear();
    }

    /**
     * **Refreshes ahead of a refusal**, rather than after one (2026-10-19).
     *
     * An access token lives fifteen minutes, so a phone that slept longer than that woke holding a
     * dead one, and the first request of every notification it opened was refused, refreshed and
     * sent again — 0.2–1.5 s of a tap, in exported opens. The desktop app's copy is no way round it:
     * it answers only a token that has not expired (`carriesThisSession`), so the reads it could have
     * answered went to the server too, and were refused there.
     *
     * Close to expiry the refresh starts and the request goes on with the token it has, which is still
     * good. Past expiry the request waits for it — but only for {@link refreshAheadMs}: a network that
     * says nothing would otherwise hold every read behind a POST that has no deadline. Either way a
     * request refused meanwhile joins the same refresh (`refreshInFlight`) instead of starting one.
     *
     * Not for a session the desktop app invented offline: its token is not refused by the app, and
     * replacing it is `state/probe.ts`'s business.
     */
    async refreshIfDue(): Promise<void> {
        if (!this.accessToken || this.offlineSession || Date.now() < this.expiresAt) {
            return;
        }
        const refreshing = this.refresh().catch(() => undefined);
        if (Date.now() < this.validUntil) {
            return;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
            refreshing,
            new Promise<void>((resolve) => {
                timer = setTimeout(resolve, refreshAheadMs);
            })
        ]);
        clearTimeout(timer);
    }

    /**
     * Returns a token that is valid now, refreshing first if the current one is close to expiry.
     * Used by the WebSocket, which cannot retry a 401 the way an HTTP call can.
     */
    async validToken(): Promise<string | undefined> {
        if (this.accessToken && Date.now() < this.expiresAt) {
            return this.accessToken;
        }
        const refreshed = await this.refresh();
        return refreshed?.accessToken;
    }

    async request<T>(path: string, options: RequestOptions = {}): Promise<T> {
        if (options.background === true && !this.options.socket) {
            return this.housekeeping.run(() => this.requestNow<T>(path, options));
        }
        return this.requestNow<T>(path, options);
    }

    /**
     * **At most three housekeeping requests at once, in the desktop and Android apps** (2026-11-21).
     *
     * There the window talks HTTP/1.1 to the app's own origin on loopback, and the WebView keeps six
     * connections to it. The phone's fourth export had six requests the app forwarded to a server
     * that was slow to answer after waking — file details, the notification list, marking it read —
     * hold all six for eight seconds, while reads the copy answers in a millisecond waited up to 13.8 s
     * to be *sent*. Requests nobody's open waits on go through this gate, so at least three
     * connections are always free for the ones it does. A browser talks to the server over the
     * socket and HTTP/2, and is not gated.
     */
    private readonly housekeeping = new Gate(3);

    private async requestNow<T>(path: string, options: RequestOptions = {}): Promise<T> {
        if (!options.skipAuth) {
            await this.refreshIfDue();
        }
        let response = await this.send(path, options);
        // An early answer out of the copy says nothing about whether the server is there.
        const ahead = response.headers.get("x-note-from-copy") === "1";
        if (!ahead) {
            this.noteOfflineness(response);
        }

        if (response.status === 401 && !options.skipAuth) {
            const refreshed = await this.refresh();
            if (refreshed) {
                response = await this.send(path, options);
                this.noteOfflineness(response);
            }
        }

        return this.readAnswer<T>(response, options);
    }

    /**
     * What an answer means, whichever transport brought it.
     *
     * Split out when writes moved onto the socket (ADR 0138): a status and a body have nothing to do
     * with how they arrived, and a client that read them two ways would be two clients. The 401
     * refresh stays above this, in {@link request}, because retrying is a transport's business.
     */
    private async readAnswer<T>(response: Response, options: RequestOptions = {}): Promise<T> {
        if (response.status === 204) {
            return undefined as T;
        }

        const payload = await this.parse(response);

        if (!response.ok) {
            // The TOTP step is not an error, but it arrives with a 401 because the request genuinely
            // was not authenticated. The caller distinguishes it by code.
            if (
                response.status === 401 &&
                typeof payload === "object" &&
                payload !== null &&
                "totpRequired" in payload
            ) {
                throw new ApiRequestError("totp_required", "Authentication code required", 401);
            }
            const error = payload as ApiError | null;
            if (response.status === 401 && !options.skipAuth) {
                this.clearSession();
                this.options.onSessionLost?.();
            }
            /*
             * `copyable` is the desktop app's, and it is read from the top level of the body rather
             * than from `error.details`, which the platform has spoken for (a `Record<string,string>`
             * of validation paths). Absent from every answer a real server writes, which is correct:
             * only the local origin is in a position to say whether waiting would help.
             */
            const local = payload as { copyable?: unknown } | null;
            throw new ApiRequestError(
                error?.error?.code ?? "internal",
                error?.error?.message ?? `Request failed with ${response.status}`,
                response.status,
                error?.error?.details,
                typeof local?.copyable === "boolean" ? local.copyable : undefined
            );
        }

        return payload as T;
    }

    /**
     * Exchanges the refresh cookie for a new session. Returns undefined when there is no usable
     * session, which is the normal case on a cold load for a signed-out visitor — not an error.
     *
     * **Throws when nobody answered.** A network error or a 5xx says nothing about the cookie, and
     * this used to clear the session for those too: a page loaded during a blip showed the sign-in
     * screen to somebody whose session was fine, and a socket reconnecting on a dead network went to
     * `closed`, which the rest of the shell reads as signed out.
     *
     * `copyFirst` asks the desktop app to answer with the session it remembers rather than going to
     * the server for one (ADR 0002). A browser ignores it and a server never sees it.
     */
    async refresh(read: { copyFirst?: boolean } = {}): Promise<AuthResult | undefined> {
        this.refreshInFlight ??= this.doRefresh(read).finally(() => {
            this.refreshInFlight = undefined;
        });
        return this.refreshInFlight;
    }

    private async doRefresh(read: { copyFirst?: boolean } = {}): Promise<AuthResult | undefined> {
        try {
            const result = await this.request<AuthResult>("/api/auth/refresh", {
                method: "POST",
                skipAuth: true,
                ...(read.copyFirst === true && { copyFirst: true })
            });
            this.setSession(result);
            return result;
        } catch (error) {
            if (refusedSession(error)) {
                // The server looked at the cookie and refused it: the session really is gone.
                this.clearSession();
                return undefined;
            }
            throw error;
        }
    }

    // --- internals ---------------------------------------------------------------------------------

    private async send(path: string, options: RequestOptions): Promise<Response> {
        const headers: Record<string, string> = {};
        if (options.body !== undefined) {
            headers["content-type"] = "application/json";
        }
        if (!options.skipAuth && this.accessToken) {
            headers.authorization = `Bearer ${this.accessToken}`;
        }
        if (options.copyFirst === true) {
            headers["x-note-copy-first"] = "1";
        }
        if (options.background === true) {
            headers["x-note-priority"] = "background";
        }

        const method = options.method ?? "GET";
        const attempt = (signal: AbortSignal | undefined): Promise<Response> =>
            fetch(`${this.baseUrl}${path}`, {
                method,
                headers,
                // The refresh cookie is httpOnly and same-site; it rides along automatically.
                credentials: "include",
                ...(options.body !== undefined && { body: JSON.stringify(options.body) }),
                ...(signal && { signal }),
                ...(options.keepalive === true && { keepalive: true })
            });

        try {
            if (method !== "GET") {
                return await attempt(options.signal);
            }
            /*
             * **A read that hears nothing is asked again, and then given up on.**
             *
             * `fetch` has no deadline of its own, and a connection that goes quiet — a phone between
             * cells, a laptop waking on a network that has not finished coming up — leaves it pending
             * for as long as TCP takes to notice, which is minutes. Every view waits on its reads, so
             * that was a room that said "Loading…" for ever. A read whose answer has not *started*
             * within {@link readFirstByteMs} is abandoned and asked once more on a fresh request, which
             * usually lands; a second silence is the network error every view already knows how to
             * show. Only the first byte is timed: a large answer arriving slowly is still arriving.
             */
            for (let round = 0; ; round++) {
                const deadline = new AbortController();
                const timer = setTimeout(() => deadline.abort(), readFirstByteMs);
                const signal = options.signal ? eitherSignal(options.signal, deadline.signal) : deadline.signal;
                try {
                    return await attempt(signal);
                } catch (error) {
                    if (!deadline.signal.aborted || options.signal?.aborted || round > 0) {
                        throw error;
                    }
                } finally {
                    clearTimeout(timer);
                }
            }
        } catch (error) {
            throw new ApiRequestError("network", "Cannot reach the server", 0, {
                cause: error instanceof Error ? error.message : String(error)
            });
        }
    }

    /**
     * A container operation (ADR 0138): over the socket in a browser, and to the window's own origin in
     * the desktop and Android app.
     *
     * **Named at each call site by the route catalogue's name**, so an operation greps to its route,
     * to its handler (`server/src/http/operations.ts`) and to its offline answer in the desktop copy
     * (`store/offline.ts`) by the same word.
     *
     * The socket's answer is turned into a `Response` so that what follows — the 204, mapping a body to
     * `ApiRequestError` — is the code every HTTP call already goes through. What the socket adds is the
     * entity tag a read is answered with, kept in {@link answers} and offered back as `ifNoneMatch`,
     * because the browser's cache does that for `fetch` and for nothing else.
     */
    protected async operate<T>(op: SocketOp, call: Operate = {}): Promise<T> {
        const socket = this.options.socket;
        if (!socket) {
            return this.operateOverHttp<T>(op, call);
        }

        const read = isSocketRead(op);
        const query = queryStrings(call.query);
        const key = read ? `${op} ${JSON.stringify(call.params ?? {})} ${JSON.stringify(query ?? {})}` : undefined;
        await this.refreshIfDue();

        for (let round = 0; ; round += 1) {
            const held = key ? this.answers.get(key) : undefined;
            let answer: { status: number; body: unknown; etag?: string | undefined };
            try {
                answer = await socket(
                    op,
                    { params: call.params, query, body: call.body, ifNoneMatch: held?.etag },
                    call.signal
                );
            } catch (error) {
                if (error instanceof Error && error.name === "AbortError") {
                    throw error;
                }
                if (error instanceof Error && error.name === "SocketRefusal") {
                    const code = (error as Error & { code: string }).code;
                    // The credential the socket holds lapsed before its `reauth` arrived. Nothing ran,
                    // so a fresh token — which the connection announces as soon as it exists — and the
                    // same call once more is exactly what the HTTP path does on a 401.
                    if (code === "unauthorized" && round === 0 && (await this.refresh())) {
                        continue;
                    }
                    throw new ApiRequestError(code as ErrorCode, error.message, statusOfRefusal(code));
                }
                throw new ApiRequestError("network", "Cannot reach the server", 0, {
                    cause: error instanceof Error ? error.message : String(error)
                });
            }

            if (key && answer.status === 304 && held) {
                this.answers.delete(key);
                this.answers.set(key, held);
                // A copy, as `fetch` would have parsed afresh: a caller that changes what it was given
                // must not change what the next caller is given.
                return structuredClone(held.body) as T;
            }
            if (key && answer.status === 200 && answer.etag) {
                this.answers.delete(key);
                this.answers.set(key, { etag: answer.etag, body: structuredClone(answer.body) });
                if (this.answers.size > heldAnswers) {
                    this.answers.delete(this.answers.keys().next().value!);
                }
            }
            return this.readAnswer<T>(answerResponse(answer));
        }
    }

    /** {@link operate} with no socket: the operation's own HTTP route, to the window's origin. */
    private operateOverHttp<T>(op: SocketOp, call: Operate): Promise<T> {
        const route = routes[op];
        const path = route.pattern.includes(":")
            ? url(op as never, call.params as never, call.query)
            : url(op as never, call.query);
        return this.request<T>(path, {
            method: route.method,
            ...(call.body !== undefined && { body: call.body }),
            ...(call.signal && { signal: call.signal }),
            ...(call.background === true && { background: true })
        });
    }

    private async parse(response: Response): Promise<unknown> {
        const contentType = response.headers.get("content-type") ?? "";
        if (!contentType.includes("application/json")) {
            return null;
        }
        try {
            return await response.json();
        } catch {
            return null;
        }
    }
}
