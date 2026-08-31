import {
    Agent as HttpAgent,
    createServer,
    request as httpRequest,
    type IncomingMessage,
    type Server,
    type ServerResponse
} from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { connect as connectTcp, type Socket } from "node:net";
import { connect as connectTls } from "node:tls";
import { Readable } from "node:stream";
import { Agent } from "undici";
import { randomBytes } from "node:crypto";
import { URL } from "node:url";
import type { Logger } from "./logger.js";
import { isOfflineToken, offlineTokenPrefix, type Session } from "./session.js";
import type { ShellSource } from "./shell-source.js";
import type { LocalStore } from "./store/store.js";
import { cacheKey } from "./store/paths.js";
import type { Outbox } from "./store/outbox.js";
import type { LocalSearch } from "./store/search.js";
import type { OfflineContainers } from "./store/containers.js";
import { setupHtml, setupPolicy, setupScript } from "./setup-page.js";

/**
 * The desktop app's own origin (ADR 0039).
 *
 * The window does not load the remote server and does not load a file. It loads **this**: an HTTP
 * server on the loopback interface that serves the shell and answers `/api` by proxying to whichever
 * Note server the user configured.
 *
 * Everything about the design follows from one thing: the shell must go on believing it is a page on
 * a server, because that belief is what the rest of the product is built on.
 *
 * - `connect-src 'self'` (D4) stays literally true, so plugin isolation in the desktop app is the
 *   same claim it is in a browser, verified by the same CSP.
 * - Blobs and plugin assets are already same-origin (ADR 0007), so they come through here too and
 *   there is exactly one place to add a cache.
 * - **The refresh cookie never reaches the renderer.** It is stripped from responses on the way in
 *   and injected on the way out, which is what lets the main process hold the session — and a
 *   background resync run with no window open — without a `Secure` cookie on a plain-HTTP origin.
 * - Offline, later, is this server answering out of the local store instead of the network. No view
 *   in the client has to know.
 *
 * ### Why not a custom protocol
 *
 * `note://` would be tidier, and the sync channel is a WebSocket: `ws:` does not exist over a custom
 * scheme, and a client that cannot open a socket is a client that cannot sync. A loopback HTTP origin
 * is the only shape that keeps the socket, the cookies and the CSP all working at once.
 *
 * ### Who else can talk to it
 *
 * Anything running as this user, in principle. So the port is random, the interface is `127.0.0.1`,
 * and every request must carry a per-launch secret — as a header the preload adds, or as the one
 * cookie this origin sets for itself. A page in somebody's browser that guesses the port gets 403
 * before the proxy has looked at the path.
 */

export interface OriginOptions {
    session: Session;
    shell: ShellSource;
    log: Logger;
    /** The local copy, when this installation keeps one. Absent means online-only (ADR 0041). */
    store?: LocalStore;
    /**
     * The peer in the middle (ADR 0042). When present it *terminates* `/api/ws` — the window talks to
     * it, and it talks to the server — rather than the two being joined byte for byte. Absent, the
     * socket is forwarded as it was, which is what an installation with no local copy wants.
     */
    gateway?: {
        handleUpgrade(request: IncomingMessage, socket: Socket, head: Buffer): void;
        /** Told when a request came back from the server, so its own socket need not wait out a backoff. */
        serverAnswered?(): void;
        /** Whether this app has a live socket to the server, which is evidence the server exists. */
        readonly online?: boolean;
    };
    /**
     * What is waiting to be sent (ADR 0043), and which actions may wait at all.
     *
     * The second half is a question only the plugin can answer, so it is answered in its manifest and
     * read from the registry — which the local copy already has, because the shell asks for it on
     * every launch.
     */
    outbox?: {
        queue: Outbox;
        deferrable(pluginId: string, action: string): boolean;
    };
    /** Answers `/api/search` out of what this machine holds when the server cannot (ADR 0044). */
    search?: LocalSearch;
    /**
     * Where a stored response is turned into rows (ADR 0061).
     *
     * Handed the same bytes the store keeps, at the same moment, so the index is current rather than
     * as current as the last sweep. It queues and writes on a timer of its own — nothing here waits
     * for the database.
     */
    projection?: { absorb(contentType: string, body: Buffer): void };
    /** Makes, renames, moves and deletes containers with no server (ADR 0046). */
    containers?: OfflineContainers;
    /**
     * How to reach the server (ADR 0048).
     *
     * Only the WebSocket forward needs this: it is the one place in the app that opens a socket by
     * hand, and so the one place the VPN cannot be applied by swapping a dispatcher. Absent means
     * straight out, which is what a machine that is already on the right network wants.
     */
    route?: {
        connect(host: string, port: number, secure: boolean): Promise<Socket>;
        /**
         * Puts every request in this process back on the direct path.
         *
         * Called when the proxy has been failing *and* a bare socket to the server opens: the network
         * is fine and the fault is on this side of it, which is the one thing restarting the app has
         * always fixed.
         */
        resetHttp?(why: string): void;
        /**
         * Whether requests are going out directly rather than through a tunnel.
         *
         * The probe dials on a connection of its own when this is true, and must not when it is not:
         * a machine that needs the VPN cannot reach the server directly, and a probe that tried would
         * fail for ever while everything else worked.
         */
        direct?(): boolean;
    };
}

/**
 * How big a response may be and still be kept.
 *
 * Storing one means holding it in memory on the way past, because the store takes a buffer and the
 * proxy streams. A 500 MB attachment through a 64 MB window is streamed and not stored, which is the
 * right trade for the one case it costs anything: the thing you cannot read offline is a video you
 * have watched once.
 */
const storableBytes = 64 * 1024 * 1024;

/** Answers that say so, rather than pretending the server said them. */
export const offlineHeader = "x-note-offline";

/**
 * How long the server has to begin answering before it is treated as not there.
 *
 * Time to first byte, and generous **while there is any reason to think the server is well**: a cold
 * search or a large listing on a loaded server is seconds, and turning a slow answer into "you are
 * offline" is a worse failure than the one this exists for.
 */
const firstByteMs = 10_000;

/**
 * The same deadline once something with room to succeed has failed to reach the server.
 *
 * Paying ten seconds again for every request after the first is what made this feel broken rather
 * than fixed — "a 20s hang is still a lot", and it was two requests each waiting out the full patient
 * deadline. The generosity is for **doubt**, and once something that waited has come back with
 * nothing there is much less of it: the copy is right there, the answer it gives is the one the window is going to get anyway,
 * and a server that has just come back proves it on the next attempt rather than on this one.
 *
 * Armed by {@link LocalOrigin.impatient}, which is the correction to the first version of this: a
 * deadline that any failure could arm is a deadline that arms itself.
 *
 * Not zero, and not a hard "we are offline, do not try". Every request still goes to the network
 * first, because a reachable server must always be the one that decides.
 */
const firstByteAfterFailureMs = 2_000;

/**
 * And the deadline for a request whose entire purpose is to find out.
 *
 * The shell asks `/api/health` on a timer so that being offline is noticed by somebody who is not
 * clicking on anything. A probe that waits ten seconds is not a probe — it is the delay it was meant
 * to measure — and this one is unauthenticated, tiny, and answered by the platform before it does any
 * work at all.
 */
const probeMs = 2_500;
/**
 * And the same probe once it is the *only* thing being waited for.
 *
 * When this proxy believes the server is gone, the probe stops being a smoke alarm and becomes the
 * question "are you back yet" — and a network that has just come back is exactly the one that answers
 * slowly. Calling that offline would leave the app impatient with everything else on the strength of
 * a deadline it set itself, so the direction the probe is asking in changes how long it will wait.
 *
 * Under the shell's own patience for this request (`state/probe.ts`), which has to be the longer of
 * the two: a probe the window abandons is an answer nobody reads.
 */
const probeWhenOfflineMs = 7_000;
/**
 * And after a while of that, longer still.
 *
 * **"Gone" and "slower than I am willing to wait" are the same observation from in here**, and the
 * only way to tell them apart is to wait longer. That matters most exactly when it is least likely to
 * be tried: a server reached through a tunnel, a forwarded port or a VPN that has just come back is
 * *slow on its first request* — the tunnel has to be re-established underneath it — and by then this
 * proxy has decided to be impatient, so it cuts off the one request that would have succeeded, which
 * keeps it impatient. A rule that feeds itself, and the reason the only thing that reliably fixed
 * this was restarting the app: a fresh process has never failed, so it waits the full ten seconds and
 * gets through.
 *
 * So patience grows with the length of the outage. A minute in, the question is no longer "is it
 * there" — it is "is it *coming back*", and that one is worth twenty seconds of nobody waiting.
 */
const longOfflineMs = 60_000;
const probeWhenLongOfflineMs = 20_000;
/** How often to repeat "still cannot reach the server", so a log shows an outage's length. */
const sayItAgainMs = 30_000;
/** How long the bare-socket question may take. See {@link LocalOrigin.canOpenASocket}. */
const socketProbeMs = 5_000;
/** And the control request beside it, which shares nothing with the client everything else uses. */
const controlMs = 8_000;
const probePath = "/api/health";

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

/** What {@link LocalOrigin.warm} hands back: the answer, and what is left of the caller's budget. */
export interface WarmedResponse {
    status: number;
    body: Buffer;
    /** Absent when the server sent no rate-limit headers, which the walk reads as "no idea". */
    rate?: { limit: number; remaining: number; resetSeconds: number };
}

export interface RunningOrigin {
    /** What the window loads. Includes the launch secret as a query parameter on the first load. */
    readonly url: string;
    readonly port: number;
    /** The secret the preload script replays as a header on every request the page makes. */
    readonly secret: string;
    close(): Promise<void>;
}

/**
 * The two path prefixes the platform's navigation cookies are scoped to: blob reads (ADR 0007) and
 * desktop releases (ADR 0101). Nothing else is ever fetched by the browser as a navigation, and
 * widening this would mean handing the session to requests the page meant to make without one.
 */
function navigable(url: URL): boolean {
    return url.pathname.startsWith("/api/blobs/") || url.pathname.startsWith("/api/desktop/");
}

/**
 * The routes that answer with a whole session, and so with the user it belongs to.
 *
 * Every one of them is a route the server sets the refresh cookie on, which is the same set this
 * proxy already sends the cookie to — a session is minted, renewed or created by exactly these.
 */
function sessionAnswer(url: URL): boolean {
    return (
        url.pathname === "/api/auth/refresh" ||
        url.pathname === "/api/auth/login" ||
        url.pathname === "/api/auth/invites/redeem" ||
        url.pathname === "/api/auth/passkeys/login"
    );
}

/** The header the preload adds, and the cookie this origin sets so plain navigations carry it too. */
export const launchHeader = "x-note-desktop";
export const launchCookie = "note_desktop";

export class LocalOrigin {
    private server: Server | undefined;
    private readonly secret = randomBytes(24).toString("base64url");

    constructor(private readonly options: OriginOptions) {}

    async start(): Promise<RunningOrigin> {
        const server = createServer((request, response) => {
            void this.handle(request, response).catch((error: unknown) => {
                this.options.log.error({ err: error, url: request.url }, "request failed");
                if (!response.headersSent) {
                    response.writeHead(502, { "content-type": "text/plain" });
                }
                response.end("The desktop app could not answer that request.");
            });
        });
        server.on("upgrade", (request, socket, head) => {
            this.upgrade(request, socket as Socket, head).catch((error: unknown) => {
                this.options.log.error({ err: error }, "socket upgrade failed");
                socket.destroy();
            });
        });

        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", resolve);
        });
        this.server = server;
        const address = server.address();
        const port = typeof address === "object" && address ? address.port : 0;
        this.options.log.info({ port }, "local origin listening");

        return {
            url: `http://127.0.0.1:${port}/?__note_desktop=${encodeURIComponent(this.secret)}`,
            port,
            secret: this.secret,
            close: () =>
                new Promise<void>((resolve) => {
                    server.close(() => resolve());
                })
        };
    }

    async stop(): Promise<void> {
        const server = this.server;
        this.server = undefined;
        if (server) {
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    }

    // --- requests ---------------------------------------------------------------------------------

    private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");

        if (!this.authorise(request, response, url)) {
            response.writeHead(403, { "content-type": "text/plain" });
            response.end("Not for you.");
            return;
        }

        if (url.pathname.startsWith("/api/")) {
            await this.proxy(request, response, url);
            return;
        }
        // The first-run page. Two paths, under a prefix nothing in the shell uses, so that asking
        // "which server?" needs no second window, no `file://` and no second preload.
        if (url.pathname === "/__setup") {
            response.writeHead(200, {
                "content-type": "text/html; charset=utf-8",
                "content-security-policy": setupPolicy
            });
            response.end(setupHtml);
            return;
        }
        if (url.pathname === "/__setup.js") {
            response.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
            response.end(setupScript);
            return;
        }
        // Path **and query**: a development server answers `styles.css?inline` with a JavaScript
        // module and `styles.css` with a stylesheet, and the shell imports the first of those.
        await this.options.shell.serve(url.pathname + url.search, response);
    }

    /**
     * The launch secret, checked once per request.
     *
     * A navigation carries it as a query parameter the first time and as a cookie afterwards, because
     * an `<img>` or a lazily imported chunk cannot add a header. Everything the shell fetches carries
     * the header as well, added by the preload — belt and braces, and the header is what a future
     * stricter mode would rely on alone.
     *
     * **The cookie is issued before the header is consulted**, and the order is the whole point. The
     * header goes on every request the window makes, including this first navigation, so checking it
     * first meant the query branch never ran and the cookie was never set — leaving the one request
     * that cannot carry a header, the `/api/ws` upgrade, with nothing to show. `webRequest`'s filter
     * is a set of `http://` patterns and a handshake's URL is `ws://`, so the header is not added to
     * it and never will be. Every socket was therefore refused, silently, and the desktop app ran
     * with no sync, no presence and no notifications while looking entirely well.
     */
    private authorise(request: IncomingMessage, response: ServerResponse, url: URL): boolean {
        if (url.searchParams.get("__note_desktop") === this.secret) {
            // First navigation: hand the page a cookie so its subresources and its socket are let
            // through too.
            response.setHeader(
                "set-cookie",
                `${launchCookie}=${this.secret}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000`
            );
            return true;
        }
        if (request.headers[launchHeader] === this.secret) {
            return true;
        }
        const cookies = request.headers.cookie ?? "";
        return cookies.split(";").some((part) => part.trim() === `${launchCookie}=${this.secret}`);
    }

    /**
     * `/api/*`, forwarded to the configured server.
     *
     * The body is streamed rather than buffered: an attachment is a `PUT` of arbitrary size through
     * this process (ADR 0007 put every byte through the platform, and the desktop app adds one more
     * hop), and buffering one would mean holding a 200 MB file in memory to hand it straight on.
     */
    private async proxy(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
        const remote = this.options.session.serverUrl();
        if (!remote) {
            response.writeHead(503, { "content-type": "application/json" });
            response.end(JSON.stringify({ code: "not_configured", message: "No server is configured yet." }));
            return;
        }

        const target = new URL(url.pathname + url.search, remote);
        const headers = new Headers();
        for (const [name, value] of Object.entries(request.headers)) {
            if (value === undefined || hopByHop.has(name) || name === "cookie" || name === "host") {
                continue;
            }
            headers.set(name, Array.isArray(value) ? value.join(", ") : value);
        }
        this.rememberBearer(headers.get("authorization"));
        // The session's own cookie, held here and never given to the page. `/api/auth/*` is the only
        // path that has ever needed it — the server scopes it there — so it is the only path it goes to.
        const cookie = this.options.session.refreshCookie();
        if (cookie && url.pathname.startsWith("/api/auth/")) {
            headers.set("cookie", cookie);
        }

        /*
         * The credential a navigation cannot carry, put back.
         *
         * An `<img src>`, an `<a download>` and a `<video>` send cookies and nothing else, which is
         * the whole reason the platform issues the media cookie (ADR 0007) and the download cookie
         * (ADR 0101). Neither can ever reach this page: the class comment above says every
         * `Set-Cookie` is taken here and never passed on, because the session lives in this process.
         *
         * So in the desktop app those requests arrived with no credential at all and were answered
         * 401 — every avatar, every inline image, and the installer link in Settings. Reported as
         * "the rocketchat profile pictures do not load", which is the visible corner of it.
         *
         * The bearer this proxy already holds goes back on, scoped exactly as the server scopes the
         * cookies it replaces: `GET`, under `/api/blobs` or `/api/desktop`, and only when the page
         * did not send a credential of its own. It reaches nothing the cookie would not have, and
         * only for a request that has already proved it came from this window.
         */
        if (this.bearer && request.method === "GET" && !headers.has("authorization") && navigable(url)) {
            headers.set("authorization", `Bearer ${this.bearer}`);
        }

        const hasBody = request.method !== "GET" && request.method !== "HEAD";
        // The key, not the URL: a children listing's `limit` is the caller's preference and must not
        // split one stored level into three rows nobody reads. See `store/paths.ts`.
        const path = cacheKey(url.pathname + url.search);
        const store = this.storeFor(request, url);

        // A content-hashed plugin asset cannot have changed, so the cached copy is the answer whether
        // or not there is a network — the same rule `packages/client/public/sw.js` follows, and the
        // reason a plugin bundle is not re-fetched on every launch.
        if (store && immutableAsset(url)) {
            const held = store.get(path);
            if (held) {
                this.answerFromStore(response, held);
                return;
            }
        }

        // A send with nowhere to send it. Written down and answered as accepted, because it has
        // been — by this machine, which will finish the job (ADR 0043).
        const deferred = await this.deferIfSend(request, url, response);
        if (deferred) {
            return;
        }

        // Structure with no server (ADR 0046): making, renaming, moving and deleting a container.
        // Same shape as the send above — tried against the network first, and answered here only
        // when there is nothing to try.
        if (await this.structureOffline(request, url, response)) {
            return;
        }

        let upstream: Response;
        /*
         * **A request that hangs is the third way to be offline, and the worst.**
         *
         * A refused connection throws and a tunnel with nothing behind it answers — both are covered
         * above. A network that goes while connections are *established* does neither: undici keeps
         * its sockets pooled, so the next request is written into a socket whose peer is no longer
         * there and simply waits, and `fetch` neither resolves nor rejects. Nothing here gave up, so
         * the copy was never consulted and the window sat on a spinner: reported as "the web requests
         * are just stuck in pending state" — a sidebar item that never expands and a chat that only
         * ever says loading. It is the transition that does it, which is why a restart looked healthy:
         * a fresh process has no pooled socket to a dead peer and its first connection fails properly.
         *
         * Aborted on **time to first byte**, not on the whole request, and the difference matters:
         * clearing the timer once the headers are in leaves a 500 MB attachment as long as it needs
         * while still refusing to wait forever for a server that will never speak.
         */
        const giveUp = new AbortController();
        const deadline = this.deadlineFor(url);
        const waiting = setTimeout(() => giveUp.abort(), deadline);
        /*
         * **The one request that decides gets a connection of its own.**
         *
         * Everything in this process shares one pooled HTTP client, and a client can be in a state no
         * request of ours can get out of — a dispatcher pointing somewhere that cannot deliver, a pool
         * whose sockets are gone. From in here that is indistinguishable from a network that has died,
         * and the only cure anybody found was restarting the application, which is exactly "use a
         * client that has never failed".
         *
         * So while this proxy believes the server is unreachable, the probe — and only the probe —
         * dials fresh, unpooled, sharing nothing. It costs one connection every few seconds during an
         * outage and it makes coming back **structurally** independent of whatever state the shared
         * client is in. Not while a tunnel is up: through one, direct is the wrong way out.
         */
        const alone =
            url.pathname === probePath && this.impatient() && this.options.route?.direct?.() !== false
                ? new Agent({ connections: 1, keepAliveTimeout: 1, keepAliveMaxTimeout: 1 })
                : undefined;
        const wasImpatient = this.impatient();
        try {
            upstream = await fetch(target, {
                ...(alone && ({ dispatcher: alone } as object)),
                method: request.method,
                headers,
                body: hasBody ? (Readable.toWeb(request) as ReadableStream<Uint8Array>) : undefined,
                // Required by undici whenever the body is a stream: we are not waiting for the response
                // before finishing the request.
                ...(hasBody && { duplex: "half" }),
                redirect: "manual",
                signal: giveUp.signal
            });
            this.reached();
            if (alone && wasImpatient) {
                /*
                 * It answered on a connection of its own while nothing through the shared client did.
                 * That is not a network fault at all: the path is clear and the client is the thing
                 * that cannot use it. Everything else in this process is still pointed at it, so put
                 * it back — this is the restart, without the restart.
                 */
                this.options.route?.resetHttp?.("the probe answered on a connection of its own");
            }
        } catch (error) {
            // Noted before anything is answered, because everything below this line is a way of
            // coping with it and none of them is a place a caller would think to look. See
            // {@link LocalOrigin.seemsOffline}.
            this.failed(url, deadline, error);
            await this.answerWithoutServer(request, url, response, path, store, error);
            return;
        } finally {
            clearTimeout(waiting);
            void alone?.close();
        }

        /*
         * **An answer is not proof that the server answered.**
         *
         * Every test this proxy made for "is the server there" was whether a request came back, and
         * the thing between this machine and the server is not always a wire. A forwarded port, a
         * dev tunnel, a captive portal and a reverse proxy whose upstream has gone all *reply* when
         * the far end is unreachable — with a 401 of their own — so `fetch` resolves, this code
         * concluded the server was fine, and the window was handed the 401. The copy was never
         * consulted, nothing said the word offline, and the 401 on `/api/auth/refresh` read as a dead
         * session: the app fell back to the sign-in screen while holding a complete local copy of the
         * workspace. Reported as "offline detection is still broken", and it was.
         *
         * So a reply that could only have come from something in between is treated exactly as a
         * refused connection is. {@link fromThePlatform} is the test, and it is deliberately narrow.
         */
        if (!(await fromThePlatform(upstream))) {
            // An impostor's answer is evidence however long it took to arrive: nothing was cut short.
            this.failed(url, firstByteMs, new Error(`answered ${upstream.status} by something else`));
            this.options.log.info(
                { path, status: upstream.status },
                "something answered for the server; treating it as unreachable"
            );
            await this.answerWithoutServer(request, url, response, path, store);
            return;
        }

        const out: Record<string, string | string[]> = {};
        upstream.headers.forEach((value, name) => {
            if (hopByHop.has(name)) {
                return;
            }
            if (name === "set-cookie") {
                // Taken, not passed on. See the class comment: the session lives in this process.
                return;
            }
            out[name] = value;
        });
        const setCookie = upstream.headers.getSetCookie?.() ?? [];
        if (setCookie.length > 0) {
            this.options.session.absorbCookies(setCookie);
        }

        response.writeHead(upstream.status, out);
        if (!upstream.body) {
            response.end();
            return;
        }

        const keeping = store !== undefined && upstream.status === 200 && !hasBody;
        /*
         * Who the session belongs to, taken from the answer that just proved it.
         *
         * Read in passing rather than kept: `storeFor` refuses `/api/auth/*` and must go on refusing
         * it — a stored *response* replayed later would be this machine deciding who is signed in.
         * What is taken is the user out of the body, into the session file beside the refresh token
         * that the same response set, so that a launch with no server has somebody to be
         * ({@link answerRefreshOffline}).
         */
        const learning = upstream.status === 200 && sessionAnswer(url);
        if (!keeping && !learning) {
            await Readable.fromWeb(upstream.body as never).pipe(response);
            return;
        }

        // Streamed *and* collected, up to the point where collecting stops being reasonable. The
        // client is never made to wait for the store: the bytes go out as they arrive and what was
        // gathered is written after the last one.
        const chunks: Buffer[] = [];
        let total = 0;
        let storable = true;
        for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) {
            const buffer = Buffer.from(chunk);
            response.write(buffer);
            if (storable) {
                total += buffer.length;
                if (total > storableBytes) {
                    storable = false;
                    chunks.length = 0;
                } else {
                    chunks.push(buffer);
                }
            }
        }
        response.end();
        if (!storable) {
            return;
        }
        const contentType = upstream.headers.get("content-type") ?? "application/octet-stream";
        const body = Buffer.concat(chunks);
        if (learning) {
            try {
                this.options.session.rememberUser((JSON.parse(body.toString("utf8")) as { user?: unknown }).user);
            } catch {
                // A session answer that is not JSON is the server's business, not this proxy's.
            }
        }
        if (keeping && store) {
            try {
                store.put(path, { status: upstream.status, contentType, body });
            } catch (error) {
                this.options.log.warn({ err: error, path }, "could not keep a response");
            }
            // And into the projection, from the same bytes rather than by reading the row back: the
            // store seals what it keeps, and this would otherwise unseal every response it just wrote.
            this.options.projection?.absorb(contentType, body);
        }
    }

    /**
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
     */
    /**
     * Everything this machine can do when the server is not reachable, whether it said so or not.
     *
     * Extracted so that a connection which is refused and a connection which is *answered by
     * something else* take the same path. They are the same situation — the platform did not hear the
     * request — and the only difference is how loudly the network lied about it.
     */
    private async answerWithoutServer(
        request: IncomingMessage,
        url: URL,
        response: ServerResponse,
        path: string,
        store: LocalStore | undefined,
        error?: unknown
    ): Promise<void> {
        // Search is the one thing the copy cannot answer from a stored response — a query it has
        // never seen has no cached answer — so it has an index of its own (ADR 0044).
        if (this.options.search && url.pathname === "/api/search") {
            await this.answerSearch(url, response);
            return;
        }

        // The session, which this process is holding and the server is not there to renew. This is
        // the line that keeps somebody signed in through a tunnel that answers 401 to everything.
        if (request.method === "POST" && url.pathname === "/api/auth/refresh") {
            this.answerRefreshOffline(response);
            return;
        }

        /*
         * The network, not the server. Everything the local copy has is fair game; everything it
         * does not have is an honest failure the shell can show, rather than a hang.
         *
         * Wrapped, because **the last thing that may throw here is the fallback**. A store that has
         * been closed — the teardown on the way out, with a window still asking — threw "database is
         * not open" out of this method, past the 503 below, into the server's catch-all: a `502` with
         * no offline header, which reads to the shell as the *server* having answered. Seen in the
         * field on `/api/health`, which is the one request whose answer the whole verdict is built
         * from.
         */
        let held: ReturnType<LocalStore["get"]> | undefined;
        try {
            held = store?.get(path);
        } catch (storeError) {
            this.options.log.warn({ err: storeError, path }, "the local copy could not be read");
        }
        if (held) {
            this.options.log.debug({ path }, "answered from the local copy");
            this.answerFromStore(response, held);
            return;
        }
        this.options.log.debug({ err: error, path }, "no server and nothing stored");
        response.writeHead(503, { "content-type": "application/json", [offlineHeader]: "1" });
        response.end(
            JSON.stringify({
                code: "offline",
                message: "This machine cannot reach the server, and does not have a copy of this."
            })
        );
    }

    private answerRefreshOffline(response: ServerResponse): void {
        const session = this.options.session;
        const user = session.user();
        const proven = session.provenAt();
        if (!session.refreshCookie() || !user || proven === undefined || Date.now() - proven > offlineSessionFor) {
            this.answerJson(response, 401, {
                code: "offline",
                message: "This machine cannot reach the server, and has no session it can continue."
            });
            return;
        }
        this.options.log.info({ proven: new Date(proven).toISOString() }, "continued the session with no server");
        this.answerJson(response, 200, {
            accessToken: `${offlineTokenPrefix}${randomBytes(18).toString("base64url")}`,
            expiresIn: offlineSessionSeconds,
            user
        });
    }

    /**
     * A search over what is here, in the platform's own answer shape so the shell needs no branch.
     *
     * **Every filter the platform's query has**, since ADR 0061: `container` walks a subtree, and the
     * date range and the type list are `where` clauses. Under ADR 0044 the last three were dropped
     * silently and `container` was declined outright, which is what the container search panel had to
     * refuse offline — a filter quietly ignored makes results look like a smaller answer rather than
     * a different question.
     */
    private async answerSearch(url: URL, response: ServerResponse): Promise<void> {
        const container = url.searchParams.get("container");
        const from = url.searchParams.get("from");
        const to = url.searchParams.get("to");
        try {
            const answer = await this.options.search!.search({
                q: url.searchParams.get("q") ?? "",
                type: url.searchParams.getAll("type"),
                ...(container ? { container } : {}),
                ...(from ? { from } : {}),
                ...(to ? { to } : {}),
                limit: Number(url.searchParams.get("limit") ?? 20),
                offset: Number(url.searchParams.get("offset") ?? 0)
            });
            response.writeHead(200, { "content-type": "application/json", [offlineHeader]: "1" });
            response.end(JSON.stringify(answer));
        } catch (error) {
            // The index is a cache of a cache; one that cannot answer is not a reason to hang the
            // request that asked. The shell shows the offline failure it already knows how to show.
            this.options.log.warn({ err: error }, "the local index could not answer a search");
            response.writeHead(503, { "content-type": "application/json", [offlineHeader]: "1" });
            response.end(JSON.stringify({ code: "offline", message: "This machine cannot search right now." }));
        }
    }

    /**
     * Takes a plugin call that cannot be made now and puts it in the outbox, if it is one of the
     * few that may wait.
     *
     * The reach into the body is the one place this proxy reads what it is forwarding, and it is
     * unavoidable: the action's name is in the body, and the action's name is the whole question.
     * Only for `POST /api/plugins/:id/rpc`, only when the request could not be made, and only for an
     * action the plugin declared deferrable.
     */
    private async deferIfSend(request: IncomingMessage, url: URL, response: ServerResponse): Promise<boolean> {
        const outbox = this.options.outbox;
        const match = /^\/api\/plugins\/([^/]+)\/rpc$/.exec(url.pathname);
        if (!outbox || !match || request.method !== "POST") {
            return false;
        }

        const body = await collect(request);
        let parsed: { containerId?: unknown; action?: unknown; payload?: unknown };
        try {
            parsed = JSON.parse(body.toString("utf8")) as typeof parsed;
        } catch {
            return false;
        }
        const { containerId, action } = parsed;
        if (typeof containerId !== "string" || typeof action !== "string") {
            return false;
        }

        // Is the server there? Asked by trying, because there is no other way to know and because a
        // reachable server must never end up with a send sitting in a queue instead.
        const server = this.options.session.serverUrl();
        if (server) {
            try {
                const forwarded = await this.forwardJson(request, url, body, server);
                await pipeJson(forwarded, response);
                return true;
            } catch {
                // Fell through to the outbox below.
            }
        }

        if (!outbox.deferrable(match[1]!, action)) {
            response.writeHead(503, { "content-type": "application/json", [offlineHeader]: "1" });
            response.end(
                JSON.stringify({
                    code: "offline",
                    message: "This needs the server, and this machine cannot reach it."
                })
            );
            return true;
        }

        const item = outbox.queue.add({
            method: "POST",
            path: url.pathname,
            payload: parsed,
            label: action === "send" ? "Message" : action,
            containerId
        });
        // 202, not 200: it has been accepted and has not happened. The shell shows "waiting to send"
        // rather than "sent", which is the difference the person needs.
        response.writeHead(202, { "content-type": "application/json", [offlineHeader]: "1" });
        response.end(JSON.stringify({ result: { queued: true, id: item.id, queuedAt: item.queuedAt } }));
        return true;
    }

    /**
     * A structural change with no server.
     *
     * The four routes the sidebar uses, and nothing else. Each is attempted against the network
     * first, because a reachable server must always be the one that decides; only a request that
     * could not be made at all is answered from here.
     */
    private async structureOffline(request: IncomingMessage, url: URL, response: ServerResponse): Promise<boolean> {
        const containers = this.options.containers;
        if (!containers) {
            return false;
        }
        const method = request.method ?? "GET";
        const create = method === "POST" && url.pathname === "/api/containers";
        const single = /^\/api\/containers\/([0-9a-fA-F-]{36})(\/move)?$/.exec(url.pathname);
        const update = method === "PATCH" && single && !single[2];
        const move = method === "POST" && single && single[2];
        const remove = method === "DELETE" && single && !single[2];
        if (!create && !update && !move && !remove) {
            return false;
        }

        const body = method === "DELETE" ? Buffer.alloc(0) : await collect(request);
        const server = this.options.session.serverUrl();
        if (server) {
            try {
                const forwarded = await this.forwardJson(request, url, body, server, method);
                await pipeJson(forwarded, response);
                return true;
            } catch {
                // No server. Answered below, from what this machine has.
            }
        }

        let parsed: Record<string, unknown> = {};
        if (body.length > 0) {
            try {
                parsed = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
            } catch {
                return false;
            }
        }

        if (create) {
            const parentId = parsed.parentId;
            const type = parsed.type;
            if (typeof parentId !== "string" || typeof type !== "string") {
                return false;
            }
            const made = containers.create({
                type,
                parentId,
                title: typeof parsed.title === "string" ? parsed.title : "",
                icon: typeof parsed.icon === "string" ? parsed.icon : null
            });
            this.answerJson(response, 200, made);
            return true;
        }

        const containerId = single![1]!;
        if (update) {
            const changed = containers.update(containerId, parsed as { title?: string; icon?: string | null });
            this.answerJson(
                response,
                changed ? 200 : 503,
                changed ?? offlineError("This machine has no copy of that container.")
            );
            return true;
        }
        if (move) {
            const parentId = parsed.parentId;
            if (typeof parentId !== "string") {
                return false;
            }
            const moved = containers.move(
                containerId,
                parentId,
                typeof parsed.index === "number" ? parsed.index : undefined
            );
            this.answerJson(response, moved ? 200 : 503, moved ?? offlineError("That move needs the server."));
            return true;
        }
        // Delete answers 204, as the platform's route does.
        const gone = containers.remove(containerId);
        if (gone) {
            response.writeHead(204, { [offlineHeader]: "1" });
            response.end();
        } else {
            this.answerJson(response, 503, offlineError("This machine has no copy of that container."));
        }
        return true;
    }

    private answerJson(response: ServerResponse, status: number, body: unknown): void {
        response.writeHead(status, { "content-type": "application/json", [offlineHeader]: "1" });
        response.end(JSON.stringify(body));
    }

    /** The ordinary forward, for a body this proxy has already read. */
    private async forwardJson(
        request: IncomingMessage,
        url: URL,
        body: Buffer,
        server: string,
        method = "POST"
    ): Promise<Response> {
        const headers = new Headers();
        for (const [name, value] of Object.entries(request.headers)) {
            if (value === undefined || hopByHop.has(name) || name === "cookie" || name === "host") {
                continue;
            }
            headers.set(name, Array.isArray(value) ? value.join(", ") : value);
        }
        // Both outcomes are recorded, because the paths that come through here — a structural change,
        // a deferrable send — return before the ordinary proxy is reached. A session spent creating
        // containers offline would otherwise leave `seemsOffline` reporting nothing was ever tried.
        //
        // And the same deadline as the ordinary path — `deadlineFor`, not a number of its own, which
        // is the part that was wrong. Every plugin call goes through here, including the ones nobody
        // is deferring: a RocketChat channel is a `POST …/rpc`, so a window that already knew it was
        // offline still spent the full patient ten seconds on each one before saying so. Reported as
        // "every loading rocketchat channel takes 10s or so", and it was this line.
        const deadline = this.deadlineFor(url);
        try {
            const answer = await fetch(new URL(url.pathname + url.search, server), {
                method,
                headers,
                // A `Buffer` is a `Uint8Array`, which is what `fetch` will take; the type it is
                // declared as here is Node's, and the two disagree only on paper.
                ...(body.length > 0 && { body: new Uint8Array(body) }),
                redirect: "manual",
                signal: AbortSignal.timeout(deadline)
            });
            this.reached();
            return answer;
        } catch (error) {
            this.failed(url, deadline, error);
            throw error;
        }
    }

    /**
     * Whether this request may be kept, and where.
     *
     * Three things are never kept, and each for its own reason: anything but a `GET`, because a write
     * is not an answer; `/api/auth/*`, because a session is the one thing a copy must not outlive; and
     * anything at all when the user has asked for no local copy.
     */
    private storeFor(request: IncomingMessage, url: URL): LocalStore | undefined {
        if (!this.options.store || request.method !== "GET") {
            return undefined;
        }
        if (url.pathname.startsWith("/api/auth/")) {
            return undefined;
        }
        return this.options.session.policy().mode === "nothing" ? undefined : this.options.store;
    }

    private answerFromStore(
        response: ServerResponse,
        held: { status: number; contentType: string; body: Buffer; fetchedAt: number }
    ): void {
        response.writeHead(held.status, {
            "content-type": held.contentType,
            // Said out loud, so the shell can tell the difference between "the server says this" and
            // "this is what this machine remembers", and show it.
            [offlineHeader]: "1",
            "x-note-fetched-at": new Date(held.fetchedAt).toISOString()
        });
        response.end(held.body);
    }

    /**
     * The access token the window last used, kept so the main process can speak for the session.
     *
     * The updater needs a credential — the release feed is behind `requireUser`, because an instance
     * that answers "which Note is this and what version does it run" to anybody has told a stranger
     * the first half of an exploit. There was no good way to get one. Minting a fresh token from the
     * held refresh cookie is the obvious idea and is *wrong*: refresh rotates, so a second consumer
     * of it races the window and reuse detection would revoke the whole family — the app would sign
     * itself out to check for an update.
     *
     * So nothing is minted. Every `/api/*` request the page makes passes through this proxy carrying
     * the bearer it already has, and this remembers the last one. It is always current, because the
     * page refreshes it for its own reasons, and it adds no credential, no bridge method and no
     * second authentication path. Undefined until the window has made one authenticated request,
     * which is what {@link Updater} treats as "not signed in yet".
     */
    private bearer: string | undefined;

    lastBearer(): string | undefined {
        return this.bearer;
    }

    /**
     * How long this particular request may wait for the first byte.
     *
     * Three answers, and the middle one is the fix for "a 20s hang is still a lot": the patient
     * deadline is for doubt, and once an attempt has failed there is little left to doubt.
     */
    private deadlineFor(url: URL): number {
        if (url.pathname === probePath) {
            if (!this.impatient()) {
                return probeMs;
            }
            const failingFor = this.gaveUpFirstAt === 0 ? 0 : Date.now() - this.gaveUpFirstAt;
            return failingFor > longOfflineMs ? probeWhenLongOfflineMs : probeWhenOfflineMs;
        }
        return this.impatient() ? firstByteAfterFailureMs : firstByteMs;
    }

    /** When the server last answered this proxy, and when it last could not be reached. */
    private reachedAt = 0;
    private failedAt = 0;
    /** The last failure that counts as evidence. See {@link LocalOrigin.impatient}. */
    private gaveUpAt = 0;

    /**
     * An answer, from anything, is proof that the server is there — and it clears everything.
     *
     * Deliberately not symmetrical with {@link LocalOrigin.failed}: a success settles the question for
     * every request that follows, while only some failures are allowed to settle it the other way.
     */
    private reached(): void {
        if (this.impatient()) {
            this.options.log.info(
                { afterSeconds: Math.round((Date.now() - this.gaveUpFirstAt) / 1000) },
                "the server answered again; giving it the patient deadline once more"
            );
        }
        this.reachedAt = Date.now();
        // The sync socket is the other half of being connected and it cannot learn this for itself:
        // it may be sitting on a thirty-second backoff, or holding one that has silently died. This
        // is the app's own proof, and it is free to pass on.
        this.options.gateway?.serverAnswered?.();
    }

    /**
     * A failure, and whether it is one this proxy is entitled to draw a conclusion from.
     *
     * The deadline the request was given is what decides. A request that waited the **patient**
     * deadline and got nothing has genuinely found something out; a request that was cut off after two
     * seconds has found out almost nothing, and must not be allowed to say so.
     */
    private failed(url: URL, deadline: number, why?: unknown): void {
        const now = Date.now();
        this.failedAt = now;
        if (url.pathname === probePath || deadline >= firstByteMs) {
            if (!this.impatient()) {
                this.options.log.info(
                    { path: url.pathname, deadline, err: why },
                    "nothing came back within the deadline; giving the server less time from now on"
                );
                this.gaveUpFirstAt = now;
                this.saidSoAt = now;
                // At the start of an outage as well as during it: the first failure is when what
                // kind of failure it is matters most.
                void this.canOpenASocket();
            } else if (now - this.saidSoAt >= sayItAgainMs) {
                // **The transition alone is not enough.** A log that says "offline" once and then
                // goes quiet for an hour cannot be told from a log of an app that has stopped
                // running, and the length of an outage is most of what anybody wants from it.
                this.saidSoAt = now;
                // At the same rhythm, the question underneath all of this, asked at the level where
                // there is nothing of ours to blame. See {@link LocalOrigin.canOpenASocket}.
                void this.canOpenASocket();
                this.options.log.info(
                    {
                        path: url.pathname,
                        forSeconds: Math.round((now - this.gaveUpFirstAt) / 1000),
                        deadline,
                        // Whether the app's *own* socket to the server is alive at this moment. When
                        // it is, the server exists and is answering — it is new connections that are
                        // not getting through, which is a network doing something specific rather
                        // than a server that has gone.
                        socketAlive: this.options.gateway?.online === true,
                        // **The whole diagnosis is in here**: refused is a server that is not
                        // listening, timed out is one that is and did not answer, and an abort is
                        // this proxy cutting off a request that might have succeeded. Three
                        // different faults that read identically without it.
                        err: why
                    },
                    "still cannot reach the server"
                );
            }
            this.gaveUpAt = now;
        }
    }

    /** When the current run of not reaching the server began, and when that was last said out loud. */
    private gaveUpFirstAt = 0;
    private saidSoAt = 0;
    /** What the last look at the network below HTTP found, in words. See {@link canOpenASocket}. */
    private lastCheck: Record<string, unknown> | undefined;

    /**
     * Can this machine open a TCP connection to the server at all?
     *
     * **The one question with nothing of ours in the answer.** Every failure above is a `fetch` that
     * did not finish, and from inside `fetch` there is no telling "nothing is listening" from
     * "something accepted and never spoke" from "our own HTTP client is wedged and never dialled".
     * Those are three faults with three different owners, and a log full of `AbortError` cannot
     * choose between them — which is precisely where an investigation stalled.
     *
     * A bare socket, opened and immediately closed, answers it: **connected** means the path is
     * clear and the fault is above this line; **refused** means nothing is listening there;
     * **timed out** means something along the way is swallowing connections. Nothing is sent and
     * nothing is read, so it cannot disturb a server, and it runs only on the thirty-second rhythm of
     * the line beside it.
     */
    private async canOpenASocket(): Promise<void> {
        const remote = this.options.session.serverUrl();
        if (!remote) {
            return;
        }
        const url = new URL(remote);
        const secure = url.protocol === "https:";
        const port = Number(url.port || (secure ? 443 : 80));
        const at = Date.now();
        const outcome = await new Promise<Record<string, unknown>>((resolve) => {
            const socket = connectTcp({ host: url.hostname, port });
            const done = (fields: Record<string, unknown>): void => {
                socket.destroy();
                resolve(fields);
            };
            socket.setTimeout(socketProbeMs, () => done({ tcp: "timed out", afterMs: Date.now() - at }));
            socket.once("connect", () =>
                done({
                    tcp: "connected",
                    inMs: Date.now() - at,
                    // **Which address answered**, which `localhost` does not tell you. On Windows it
                    // resolves to `::1` before `127.0.0.1`, so a listener left behind on one family
                    // accepts every connection while the thing that actually forwards traffic is on
                    // the other — and the two are indistinguishable in every message above this line.
                    at: `${socket.remoteAddress ?? "?"}:${socket.remotePort ?? "?"}`
                })
            );
            socket.once("error", (error: NodeJS.ErrnoException) =>
                done({ tcp: "refused", code: error.code, afterMs: Date.now() - at })
            );
        });
        if (outcome.tcp !== "connected") {
            const verdict =
                outcome.tcp === "refused"
                    ? `nothing is listening on ${url.hostname}:${port}`
                    : `${url.hostname}:${port} does not answer a connection at all — the network between here and there is swallowing it`;
            this.lastCheck = { at: new Date().toISOString(), verdict, tcp: String(outcome.tcp) };
            this.options.log.info(
                { host: url.hostname, port, ...outcome, verdict },
                "asked whether a bare socket to the server can be opened at all"
            );
            return;
        }

        /*
         * **The socket opened, so ask the next question: is it HTTP, or is it us?**
         *
         * A control request, deliberately not through `fetch`: `node:http` on a fresh agent, so
         * nothing about it is shared with the client every other request in this process uses. That
         * is the whole point of it. `fetch` failing while this succeeds is not a network fault at
         * all — it is our HTTP client, wedged, and the only cure anybody had found for that was
         * restarting the application.
         *
         * Three outcomes, three different owners, and one line in the log that says which:
         *
         * - **refused** — nothing is listening there. The app is right and the server is not up.
         * - **connected**, control **timed out** — something accepts and never answers. A forwarded
         *   port or a tunnel whose far end has gone: the app is right, and the fault is between.
         * - **connected**, control **answered** — the path is clear and only *our* requests fail.
         *   That one is ours, and it is acted on below.
         */
        const control = await this.controlRequest(url, port);
        /*
         * **And if that failed, ask each family separately.**
         *
         * `localhost` is two addresses on Windows and the runtime picks between them. A forwarder left
         * listening on one while the working one is on the other produces exactly what is seen above —
         * a connection accepted in a millisecond and an answer that never comes — and no message
         * anywhere says which address it was talking to. When one family answers and the other does
         * not, that is the whole fault, in one line, and it is not one anybody would guess at.
         */
        const perFamily =
            control.answered === true
                ? undefined
                : {
                      ipv4: await this.controlRequest(url, port, 4),
                      ipv6: await this.controlRequest(url, port, 6)
                  };
        /*
         * And say what it means, in words, because the numbers above are only useful to somebody who
         * already knows what they are looking at. Every fault in this area has been reported as "it
         * says offline", and the app has been able to tell these three apart for one release; saying
         * which is what turns a report into an instruction.
         */
        const verdict =
            control.answered === true
                ? `requests answer on a connection of their own; this app's HTTP client was the problem`
                : `something on ${url.hostname}:${port} accepts connections and does not answer — a forwarded port, a tunnel or a proxy whose far end has gone`;
        this.lastCheck = { at: new Date().toISOString(), verdict, tcp: String(outcome.tcp), control };
        this.options.log.info(
            { host: url.hostname, port, ...outcome, control, ...(perFamily && { perFamily }), verdict },
            "asked whether a bare socket to the server can be opened at all"
        );

        if (control.answered === true && this.impatient()) {
            this.options.route?.resetHttp?.(
                "a plain request to the server answered while nothing through the usual client does"
            );
        }
    }

    /**
     * One request to `/api/health`, on a connection nothing else in this process has touched.
     *
     * `node:http` rather than `fetch`, with `keepAlive: false` and an agent of its own: the point is
     * to share **nothing** with the pooled client that every other request goes through, so that a
     * disagreement between the two is evidence about that client rather than about the network.
     */
    private async controlRequest(url: URL, port: number, family?: 4 | 6): Promise<Record<string, unknown>> {
        const at = Date.now();
        const secure = url.protocol === "https:";
        return new Promise<Record<string, unknown>>((resolve) => {
            const request = (secure ? httpsRequest : httpRequest)(
                {
                    host: url.hostname,
                    port,
                    ...(family && { family, autoSelectFamily: false }),
                    path: probePath,
                    method: "GET",
                    agent: secure ? new HttpsAgent({ keepAlive: false }) : new HttpAgent({ keepAlive: false }),
                    timeout: controlMs
                },
                (answer) => {
                    answer.resume();
                    resolve({ answered: true, status: answer.statusCode, inMs: Date.now() - at });
                    request.destroy();
                }
            );
            request.on("timeout", () => {
                resolve({ answered: false, why: "timed out", afterMs: Date.now() - at });
                request.destroy();
            });
            request.on("error", (error: NodeJS.ErrnoException) =>
                resolve({ answered: false, why: error.code ?? error.message, afterMs: Date.now() - at })
            );
            request.end();
        });
    }

    /**
     * What this proxy currently believes, in one object a person can send to somebody.
     *
     * Every number here is an *age in seconds* rather than a timestamp, because the question being
     * asked of it is always "when did that last happen, relative to the thing I just saw go wrong",
     * and a reader should not have to subtract clocks in their head to find out.
     */
    diagnostics(): Record<string, unknown> {
        const now = Date.now();
        const since = (at: number): number | null => (at === 0 ? null : Math.round((now - at) / 100) / 10);
        const ordinary = new URL("/api/containers/roots", "http://x");
        return {
            serverUrl: this.options.session.serverUrl() ?? null,
            secondsSinceAnswer: since(this.reachedAt),
            secondsSinceFailure: since(this.failedAt),
            secondsSinceGaveUp: since(this.gaveUpAt),
            impatient: this.impatient(),
            deadlineNowMs: this.deadlineFor(ordinary),
            probeDeadlineNowMs: this.deadlineFor(new URL(probePath, "http://x")),
            hasBearer: this.bearer !== undefined,
            // The plainest sentence this process can offer about why nothing is getting through.
            lastCheck: this.lastCheck ?? null,
            copy: this.options.session.policy().mode,
            has: {
                store: this.options.store !== undefined,
                search: this.options.search !== undefined,
                outbox: this.options.outbox !== undefined,
                containers: this.options.containers !== undefined,
                gateway: this.options.gateway !== undefined
            }
        };
    }

    /**
     * Whether to stop giving the server the benefit of the doubt.
     *
     * **Not "did the last request fail", which is a latch.** The first version of this was armed by
     * any failure at all — and the impatient deadline is itself a cause of failure, so a server that
     * was reachable but slower than two seconds failed, which armed the two seconds, which failed the
     * next request, and a window could sit there indefinitely refusing to wait long enough for the
     * answer it was asking for. Reachable, showing the copy, never recovering. Reported as a
     * "pseudo-online mode", and the shape of it is a rule that feeds itself.
     *
     * So a failure only counts when the request that had it was given room to succeed: the probe,
     * whose deadline nothing else can shorten, or a request that waited the full patient deadline.
     * Impatience can therefore be *entered* on evidence and can never sustain itself on its own
     * consequences, and any answer at all leaves it — being wrong in that direction costs nobody
     * anything, because the next slow request will arm it again.
     */
    private impatient(): boolean {
        return this.gaveUpAt > this.reachedAt;
    }

    /**
     * Whether the last attempt to reach the server failed — the main process's own answer to a
     * question only it can settle.
     *
     * By trying, because there is no other way: a machine with a network interface, a route and a DNS
     * answer can still be behind a portal, on a VPN that has dropped, or looking at a server that is
     * being restarted. Every one of those is a `fetch` that throws, and this is the record of it.
     *
     * It exists for {@link Updater}, which without it reported "Sign in first" to a person who was
     * signed in: an offline session token is deliberately never recorded as the bearer, so a copy
     * that *started* offline has none, and "no bearer" is indistinguishable from "not signed in"
     * unless something separately knows the network is gone.
     *
     * `false` before the first request of a launch, which is the right way round — nothing is known
     * yet, and guessing offline would make the first check of every launch a wrong one.
     */
    seemsOffline(): boolean {
        return this.failedAt > this.reachedAt;
    }

    /**
     * Fetches one `GET /api/…` from the server and keeps it, exactly as a proxied request would.
     *
     * This is the door the backfill goes through (ADR 0041's walk), and it is a method here rather
     * than a `fetch` in that class for one reason: **the store is keyed by `pathname + search`**, so
     * a copy fetched under a URL a client would never send is a row nothing will ever read. Going
     * through the proxy's own vocabulary makes that impossible to get subtly wrong, and it means the
     * projection is fed from the same bytes at the same moment, as it is on the request path.
     *
     * `undefined` when there is nothing to ask with or nowhere to ask — no bearer yet, no server, or
     * a policy that keeps nothing. The caller reads that as "not now" rather than as a failure.
     */
    async warm(path: string): Promise<WarmedResponse | undefined> {
        const store = this.options.store;
        const remote = this.options.session.serverUrl();
        const bearer = this.bearer;
        if (!store || !remote || !bearer || this.options.session.policy().mode === "nothing") {
            return undefined;
        }
        // The backfill's own deadline. It runs on a timer and nobody is watching it, which is exactly
        // why a hung request here is worth refusing: a walk that stops on one socket stops for good.
        const target = new URL(path, remote);
        const upstream = await fetch(target, {
            headers: { authorization: `Bearer ${bearer}`, accept: "*/*" },
            redirect: "manual",
            signal: AbortSignal.timeout(this.deadlineFor(target))
        });
        this.reached();
        // What the server says is left of this caller's budget, so a walk can spend it rather than
        // guess at it. `@fastify/rate-limit` sends these on every answer, including the 429.
        const budget = {
            limit: Number(upstream.headers.get("x-ratelimit-limit")),
            remaining: Number(upstream.headers.get("x-ratelimit-remaining")),
            resetSeconds: Number(upstream.headers.get("x-ratelimit-reset"))
        };
        const rate = Object.values(budget).every((value) => Number.isFinite(value)) ? budget : undefined;
        if (upstream.status !== 200) {
            return { status: upstream.status, body: Buffer.from(await upstream.arrayBuffer()), ...(rate && { rate }) };
        }

        /*
         * The 64 MB ceiling, applied **before** the bytes are in memory rather than after.
         *
         * On the request path a body too big to keep is still streamed to the window, so collecting
         * it and finding out is free — the bytes were passing through anyway. Here nobody is waiting
         * for them: a body this size cannot be stored, so downloading it is bandwidth spent to throw
         * it away, and `arrayBuffer()` on a two-gigabyte video would do that inside the main process.
         * A declared length is refused outright; an undeclared one is cut off the moment it passes
         * the line.
         */
        const declared = Number(upstream.headers.get("content-length"));
        if (Number.isFinite(declared) && declared > storableBytes) {
            await upstream.body?.cancel();
            this.options.log.debug({ path, declared }, "too big for the local copy; left on the server");
            return { status: 200, body: Buffer.alloc(0), ...(rate && { rate }) };
        }
        const chunks: Buffer[] = [];
        let total = 0;
        // The same cast the streaming path above uses: a `ReadableStream` is async-iterable in Node
        // and has been for years, and the DOM lib this project compiles against does not say so.
        const incoming = (upstream.body ?? []) as unknown as AsyncIterable<Uint8Array>;
        for await (const chunk of incoming) {
            total += chunk.length;
            if (total > storableBytes) {
                this.options.log.debug({ path }, "too big for the local copy; left on the server");
                return { status: 200, body: Buffer.alloc(0), ...(rate && { rate }) };
            }
            chunks.push(Buffer.from(chunk));
        }

        const body = Buffer.concat(chunks);
        const contentType = upstream.headers.get("content-type") ?? "application/octet-stream";
        try {
            store.put(cacheKey(path), { status: 200, contentType, body });
        } catch (error) {
            this.options.log.warn({ err: error, path }, "could not keep a response");
        }
        this.options.projection?.absorb(contentType, body);
        return { status: 200, body, ...(rate && { rate }) };
    }

    /**
     * Keeps a body the caller already has, under the URL a client would have fetched it from.
     *
     * One request answers several: a listing carries whole container rows, in the same shape the
     * single-container route returns, so the walk can fill `/api/containers/<id>` for a page of
     * children without asking for any of them again. That is a third of its requests.
     */
    keep(path: string, contentType: string, body: Buffer): void {
        const store = this.options.store;
        if (!store || this.options.session.policy().mode === "nothing") {
            return;
        }
        try {
            store.put(cacheKey(path), { status: 200, contentType, body });
        } catch (error) {
            this.options.log.warn({ err: error, path }, "could not keep a response");
        }
        this.options.projection?.absorb(contentType, body);
    }

    /** What the copy holds for a path, so a walk can skip fetching what it already has. */
    held(path: string): { body: Buffer; fetchedAt: number } | undefined {
        const row = this.options.store?.get(cacheKey(path));
        return row && { body: row.body, fetchedAt: row.fetchedAt };
    }

    /**
     * Whether the copy holds a path, without opening it.
     *
     * The question the plugin-asset pass asks about a thousand files on a timer. Through
     * {@link held} that would be a thousand decryptions to learn that nothing needs doing, and would
     * restamp every row it touched — telling the eviction that the whole bundle was just used.
     */
    holds(path: string): boolean {
        return this.options.store?.has(cacheKey(path)) ?? false;
    }

    private rememberBearer(header: string | null): void {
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
        this.bearer = token;
    }

    /**
     * The one WebSocket, forwarded byte for byte.
     *
     * Nothing here parses a frame. An upgrade is an HTTP request whose answer turns the connection
     * into a pipe, so the request is replayed upstream and the two sockets are joined — which means
     * the sync, presence, notification and agent channels all work with no knowledge of any of them.
     */
    private async upgrade(request: IncomingMessage, socket: Socket, head: Buffer): Promise<void> {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        const cookies = request.headers.cookie ?? "";
        const permitted =
            request.headers[launchHeader] === this.secret ||
            cookies.split(";").some((part) => part.trim() === `${launchCookie}=${this.secret}`);
        if (!permitted) {
            socket.destroy();
            return;
        }
        const remote = this.options.session.serverUrl();

        // With a local peer, this process *is* the other end: it answers subscribes from the
        // documents it holds and keeps its own socket to the server. Without one there is nothing to
        // terminate the protocol with, so the two sockets are joined and neither end knows.
        if (this.options.gateway && url.pathname === "/api/ws") {
            this.options.gateway.handleUpgrade(request, socket, head);
            return;
        }

        if (!remote) {
            socket.destroy();
            return;
        }
        const target = new URL(url.pathname + url.search, remote);
        const secure = target.protocol === "https:";
        const port = Number(target.port || (secure ? 443 : 80));
        let upstream: Socket;
        try {
            upstream = this.options.route
                ? await this.options.route.connect(target.hostname, port, secure)
                : secure
                  ? connectTls({ host: target.hostname, port, servername: target.hostname })
                  : connectTcp({ host: target.hostname, port });
        } catch (error) {
            this.options.log.warn({ err: error }, "upstream socket failed");
            socket.destroy();
            return;
        }

        upstream.on("error", (error) => {
            this.options.log.warn({ err: error }, "upstream socket failed");
            socket.destroy();
        });
        socket.on("error", () => upstream.destroy());

        // A socket that came back from the route has already connected — the tunnel's own handshake
        // happened before it was handed over — so there is no event left to wait for.
        if (!this.options.route) {
            await new Promise<void>((resolve) => upstream.once(secure ? "secureConnect" : "connect", resolve));
        }

        const lines = [`GET ${target.pathname}${target.search} HTTP/1.1`, `Host: ${target.host}`];
        for (const [name, value] of Object.entries(request.headers)) {
            if (value === undefined || name === "host" || name === "cookie") {
                continue;
            }
            lines.push(`${name}: ${Array.isArray(value) ? value.join(", ") : value}`);
        }
        upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
        if (head.length > 0) {
            upstream.write(head);
        }
        upstream.pipe(socket);
        socket.pipe(upstream);
    }
}

/**
 * A plugin asset the platform has marked content-hashed. Its name cannot describe two different
 * files, so a stored copy is as good as a fetched one and better than a round trip.
 */
function immutableAsset(url: URL): boolean {
    return /^\/api\/plugins\/[^/]+\/assets\//.test(url.pathname) && /-[0-9a-f]{8,}\./.test(url.pathname);
}

/**
 * The statuses something in between invents when it cannot reach the machine behind it.
 *
 * Narrow on purpose. Every one of these is a status the platform *also* uses, so none of them is
 * evidence on its own — what follows is a look at the body, and the list exists only to keep that
 * look off the ordinary path. A 200, a 404, a 429 are answers nothing but the platform would give to
 * these routes.
 */
const spokenFor = new Set([401, 403, 407, 502, 503, 504, 511]);

/**
 * Whether this answer came from a Note server, judged from the answer alone.
 *
 * There is no header to check — the platform stamps nothing that identifies it, and inferring it from
 * the security headers would be reading a library's defaults as a signature. What it does do, without
 * exception, is answer every failure in one shape: `{"error":{"code":…}}`. A dev tunnel with no
 * machine behind it, a captive portal and a reverse proxy with a dead upstream all answer in their
 * own, and none of them has ever heard of that envelope.
 *
 * Cloned rather than read, so the body is still there for the window when the answer turns out to be
 * genuine. These bodies are one short sentence; nothing here is streamed.
 *
 * Wrong in the safe direction by construction: anything it cannot parse is treated as an impostor,
 * which costs an answer from the local copy instead of an error the window could not have used
 * anyway.
 */
async function fromThePlatform(upstream: Response): Promise<boolean> {
    if (!spokenFor.has(upstream.status)) {
        return true;
    }
    if (!(upstream.headers.get("content-type") ?? "").includes("json")) {
        return false;
    }
    try {
        const body = (await upstream.clone().json()) as { error?: { code?: unknown } };
        return typeof body?.error?.code === "string";
    } catch {
        return false;
    }
}

/** The platform's error shape, so a failure offline reads like any other failure. */
function offlineError(message: string): { code: string; message: string } {
    return { code: "offline", message };
}

/** Reads a request body into memory. Only used for a plugin call, which is a small JSON object. */
async function collect(request: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
        chunks.push(Buffer.from(chunk as Uint8Array));
    }
    return Buffer.concat(chunks);
}

/** Hands a fetched response back through the proxy, headers and all. */
async function pipeJson(upstream: Response, response: ServerResponse): Promise<void> {
    const out: Record<string, string> = {};
    upstream.headers.forEach((value, name) => {
        if (!hopByHop.has(name) && name !== "set-cookie") {
            out[name] = value;
        }
    });
    response.writeHead(upstream.status, out);
    response.end(Buffer.from(await upstream.arrayBuffer()));
}

/** Headers that describe *this* connection and must not be forwarded onto the next one. */
const hopByHop = new Set([
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "content-length",
    "host"
]);
