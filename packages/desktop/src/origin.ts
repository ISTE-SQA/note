import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { randomBytes } from "node:crypto";
import { URL } from "node:url";
import { launchReads, type LaunchRead } from "@note/protocol";
import type { Logger } from "./logger.js";
import type { Session } from "./session.js";
import type { UpstreamCaller } from "./sync/upstream-calls.js";
import type { ShellSource } from "./shell-source.js";
import type { LocalStore } from "./store/store.js";
import type { StoredEncoding } from "@note/compression";
import type { Outbox } from "./store/outbox.js";
import type { LocalSearch } from "./store/search.js";
import type { OfflineContainers } from "./store/containers.js";
import type { ContainerModel } from "./store/model.js";
import type { LocalUploads } from "./store/uploads.js";
import { setupHtml, setupPolicy, setupScript, type SetupDefaults } from "./setup-page.js";
import { newRequestCost, requestCost } from "./request-cost.js";
import type { OriginContext } from "./origin/context.js";
import { forward } from "./origin/forward.js";
import { copyFirstHeader } from "./origin/headers.js";
import { answerRefreshOffline } from "./origin/held-session.js";
import { refreshOutlivesMs } from "./origin/late-refresh.js";
import { Reachability } from "./origin/reachability.js";
import { RequestTiming } from "./origin/request-timing.js";
import { joinSocket } from "./origin/socket.js";
import { fetchUpstream } from "./origin/walk.js";

/**
 * The desktop app's own origin (ADR 0002).
 *
 * The window does not load the remote server and does not load a file. It loads **this**: an HTTP
 * server on the loopback interface that serves the shell and answers `/api` by proxying to whichever
 * Note server the user configured.
 *
 * Everything about the design follows from one thing: the shell must go on believing it is a page on
 * a server, because that belief is what the rest of the product is built on.
 *
 * - `connect-src 'self'` stays literally true, so plugin isolation in the desktop app is the
 *   same claim it is in a browser, verified by the same CSP.
 * - Blobs and plugin assets are already same-origin (ADR 0005), so they come through here too and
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
 *
 * ### Where the parts are
 *
 * This file is the server, the guard and the public face. What happens to one `/api/*` request is
 * `origin/forward.ts`, which tries in turn the copy ahead of the server (`from-copy.ts`), the writes
 * this machine takes on (`uploads.ts`, `queued-writes.ts`, `structure.ts`, `workspaces.ts`,
 * `blob-safety.ts`) and the server, falling back to `without-server.ts`. `reachability.ts` is what
 * this proxy believes about the server, `walk.ts` the copy's own reads, `socket.ts` the WebSocket.
 */

/** The parts of {@link OriginOptions} that are the local copy's, and come and go with it. */
export type CopyParts = Pick<
    OriginOptions,
    "store" | "gateway" | "outbox" | "search" | "projection" | "containers" | "model" | "uploads" | "forget"
>;
const copyKeys = [
    "store",
    "gateway",
    "outbox",
    "search",
    "projection",
    "model",
    "containers",
    "uploads",
    "forget"
] as const satisfies readonly (keyof CopyParts)[];

export interface OriginOptions {
    session: Session;
    shell: ShellSource;
    log: Logger;
    /**
     * The app's socket, for the calls it carries (ADR 0138): every container operation a window makes
     * that this machine cannot answer goes to the server on it rather than as a `fetch`. Answers
     * `undefined` for anything else, which is then fetched as it always was.
     */
    upstream?: UpstreamCaller;
    /**
     * Told whenever the server itself answered a request (`Reachability.reached`), as the gateway is.
     * The access sweep's door for a machine whose socket never connects (`AccessSweep.answered`).
     */
    serverReached?(): void;
    /**
     * The bridge, where the host has no preload to carry one (ADR 0211). The Android app's WebView
     * reaches its host over `/__native/*` on this origin, behind the same launch secret as
     * everything else; answers `true` when it handled the request.
     */
    native?: (request: IncomingMessage, response: ServerResponse, url: URL) => Promise<boolean>;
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
     * What is waiting to be sent (ADR 0042), and which actions may wait at all.
     *
     * The second half is a question only the plugin can answer, so it is answered in its manifest and
     * read from the registry — which the local copy already has, because the shell asks for it on
     * every launch.
     */
    outbox?: {
        queue: Outbox;
        deferrable(pluginId: string, action: string): boolean;
    };
    /** Answers `/api/search` out of what this machine holds when the server cannot (ADR 0041). */
    search?: LocalSearch;
    /**
     * What the first-run page starts out knowing, from the build that made this installer.
     *
     * Absent in a checkout and in an installer built without `--server`, which is the state the page
     * has always been in: it asks, and nothing is prefilled.
     *
     * A function as well, because what the page should say can change while the app runs: a saved
     * address this app refuses is explained on the page only for as long as it is still the saved one.
     */
    setup?: SetupDefaults | (() => SetupDefaults);
    /**
     * Where a stored response is turned into rows (ADR 0041).
     *
     * Handed the same bytes the store keeps, at the same moment, so the index is current rather than
     * as current as the last sweep. It queues and writes on a timer of its own — nothing here waits
     * for the database.
     */
    projection?: { absorb(contentType: string, body: Buffer, path?: string): void; flush(): Promise<void> };
    /**
     * Container reads, answered from rows (ADR 0135). Tried **before** the response cache and
     * falling through to it, so this is strictly more than the copy could answer and never less:
     * a level the model declines is a level the cache may still hold under the URL it arrived on.
     */
    model?: ContainerModel;
    /** Makes, renames, moves and deletes containers with no server (ADR 0042). */
    containers?: OfflineContainers;
    /**
     * Takes a file on this machine at once and delivers it afterwards (ADR 0227): the upload's `PUT`
     * is answered here, and a call that needs the server to hold those bytes waits for them.
     */
    uploads?: LocalUploads;
    /**
     * Drops one container from the copy — its row, bodies, files and document (`forgetContainer` in
     * `core.ts`). Asked when the server says a container this copy holds does not exist.
     */
    forget?: (containerId: string) => void;
}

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

/** The header the preload adds, and the cookie this origin sets so plain navigations carry it too. */
export const launchHeader = "x-note-desktop";
/** See {@link launchHeader}. */
export const launchCookie = "note_desktop";

/**
 * What the sandbox (ADR 0225) loads, which is answered without the launch secret.
 *
 * The sandbox is framed `sandbox="allow-scripts"`, so its document has an opaque origin and every
 * request it makes is cross-site — and a `SameSite=Strict` cookie is not sent cross-site. Its own
 * navigation is the parent's and carries the cookie; its loader and the renderer's bundle do not.
 * The desktop app never noticed, because Electron's `webRequest` puts the header on every request
 * whatever its origin, but Android's WebView has only the cookie: the frame loaded and its script was
 * refused, and an Office file showed "Loading…" until the viewer gave up.
 *
 * Both are things the server hands to anybody without a session — the shell's static files and a
 * plugin's content-hashed assets — so answering them here without the secret tells a page that
 * guessed the port nothing the server would not. Reads only.
 */
function opensWithoutSecret(request: IncomingMessage, url: URL): boolean {
    if (request.method !== "GET" && request.method !== "HEAD") {
        return false;
    }
    return url.pathname.startsWith("/sandbox/") || /^\/api\/plugins\/[^/]+\/assets\//.test(url.pathname);
}

/**
 * A request let in without the launch secret, with every credential it carried taken off (L31 of the
 * 2026-12-14 review): the bearer the main process reads with is learnt from what passes through, and
 * another process on this machine could otherwise set it — and the copy-first header, which asks for
 * answers out of the copy.
 */
function anonymised(request: IncomingMessage): IncomingMessage {
    for (const name of ["authorization", "cookie", "proxy-authorization", copyFirstHeader]) {
        delete request.headers[name];
    }
    return request;
}

/**
 * The loopback origin the window loads (ADR 0002): serves the shell, answers `/api/*` out of the
 * local copy or by proxying to the configured server, and holds the session. See the module comment.
 */
export class LocalOrigin {
    private server: Server | undefined;
    /** For `Server-Timing: stalled` and the slow-answer log — see `origin/request-timing.ts`. */
    private readonly timing: RequestTiming;
    private readonly secret = randomBytes(24).toString("base64url");
    /** The port this origin listens on, once it does: half of the only `Host` it answers. */
    private port: number | undefined;
    /** The state every step under `origin/` shares: these options, the reachability, the bearer. */
    private readonly ctx: OriginContext;

    constructor(private readonly options: OriginOptions) {
        this.timing = new RequestTiming(options);
        this.ctx = { options, reach: new Reachability(options), bearer: undefined, offlineKey: randomBytes(32) };
        // A session that ended takes the offline tokens minted for it, and the window's last bearer,
        // with it (M11): neither may stand for an account nobody is signed in as.
        options.session.onSignedOut?.(() => {
            this.ctx.offlineKey = randomBytes(32);
            this.ctx.bearer = undefined;
        });
    }

    /**
     * Hands this origin the local copy's parts, or takes them away.
     *
     * The copy belongs to an account (ADR 0112) and the origin does not: it is built once, before
     * anybody has signed in, and serves the shell for as long as the app runs. So the copy is
     * attached to it when an account is known and swapped when a different one signs in, rather
     * than the origin being rebuilt around each. Everything here reads `this.options` at the moment
     * of a request, which is what makes the swap safe.
     */
    attachCopy(copy: CopyParts): void {
        this.detachCopy();
        Object.assign(this.options, copy);
    }

    detachCopy(): void {
        for (const key of copyKeys) {
            delete this.options[key];
        }
    }

    async start(): Promise<RunningOrigin> {
        this.timing.start();
        const server = createServer((request, response) => {
            const cost = newRequestCost();
            cost.background = request.headers["x-note-priority"] === "background";
            this.timing.time(request, response, cost);
            void requestCost
                .run(cost, () => this.handle(request, response))
                .catch((error: unknown) => {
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

        /*
         * **The same port as last launch, because the port is part of the origin.**
         *
         * This was `listen(0)` — whatever the operating system has free — which is right for a server
         * nobody has to find, and wrong for one whose address a browser uses as an identity. The
         * window loads `http://127.0.0.1:<port>`, so a new port every launch is a **new origin every
         * launch**, and everything a browser keys by origin starts empty: `localStorage` above all,
         * which under ADR 0008 is where the shell keeps the arrangement you are working in, which
         * workspaces the rail has open, and which plugin updates you have already seen. The web
         * version at a fixed address keeps all of it. See {@link Session.originPort} for what the
         * randomness was buying and why the launch secret is what actually guards this.
         *
         * A remembered port that something else has taken is not an error — it is Tuesday, on a
         * machine with other software on it. Falling back to a fresh one costs this launch its
         * `localStorage` and nothing else, and the new port is what gets remembered.
         */
        const remembered = this.options.session.originPort();
        await this.listenWhereItWas(server, remembered);
        this.server = server;
        const address = server.address();
        const port = typeof address === "object" && address ? address.port : 0;
        this.port = port;
        this.options.session.rememberOriginPort(port);
        this.options.log.info({ port, remembered: port === remembered }, "local origin listening");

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

    /** Listens on loopback at `remembered`, or on a fresh port when there is none or it is taken. */
    private async listenWhereItWas(server: Server, remembered: number | undefined): Promise<void> {
        if (remembered) {
            try {
                await listenOn(server, remembered);
            } catch (error) {
                this.options.log.info(
                    { err: error, port: remembered },
                    "the port this app used last time is taken; asking for another"
                );
                await listenOn(server, 0);
            }
        } else {
            await listenOn(server, 0);
        }
    }

    async stop(): Promise<void> {
        this.timing.stop();
        const server = this.server;
        this.server = undefined;
        if (server) {
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    }

    // --- requests ---------------------------------------------------------------------------------

    private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");

        // Addressed by any other name is refused whatever it carries (DNS rebinding, L31).
        const here = this.addressedHere(request);
        const secret = here && this.authorise(request, response, url);
        if (!secret && !(here && opensWithoutSecret(request, url))) {
            response.writeHead(403, { "content-type": "text/plain" });
            response.end("Not for you.");
            return;
        }

        if (url.pathname.startsWith("/api/")) {
            // Let in without the secret: answered as nobody, and nothing it says is learnt (L31).
            if (!secret) {
                await forward(this.ctx, anonymised(request), response, url, true);
                return;
            }
            await this.proxy(request, response, url);
            return;
        }
        if (url.pathname.startsWith("/__native/") && this.options.native) {
            if (await this.options.native(request, response, url)) {
                return;
            }
        }
        // The first-run page. Two paths, under a prefix nothing in the shell uses, so that asking
        // "which server?" needs no second window, no `file://` and no second preload.
        if (url.pathname === "/__setup") {
            response.writeHead(200, {
                "content-type": "text/html; charset=utf-8",
                "content-security-policy": setupPolicy
            });
            const setup = this.options.setup;
            response.end(setupHtml(typeof setup === "function" ? setup() : setup));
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
        return this.carriesSecret(request);
    }

    /**
     * Whether a request is addressed to this origin by the name the window uses: `Host` is exactly
     * `127.0.0.1:<port>` (L31 of the 2026-12-14 review). A page elsewhere that rebinds its own DNS name
     * to 127.0.0.1 reaches this port with its own name in `Host`; the launch secret already refuses it
     * everything but the secretless reads, and this refuses it those too, and the socket.
     */
    private addressedHere(request: IncomingMessage): boolean {
        return this.port !== undefined && request.headers.host === `127.0.0.1:${this.port}`;
    }

    /** Whether a request carries the launch secret as the preload's header or as this origin's cookie. */
    private carriesSecret(request: IncomingMessage): boolean {
        if (request.headers[launchHeader] === this.secret) {
            return true;
        }
        const cookies = request.headers.cookie ?? "";
        return cookies.split(";").some((part) => part.trim() === `${launchCookie}=${this.secret}`);
    }

    /** The refresh in flight, which the next one waits behind. See {@link proxy}. */
    private refreshing: Promise<void> = Promise.resolve();

    /**
     * `/api/*`, forwarded to the configured server.
     *
     * The body is streamed rather than buffered: an attachment is a `PUT` of arbitrary size through
     * this process (ADR 0005 put every byte through the platform, and the desktop app adds one more
     * hop), and buffering one would mean holding a 200 MB file in memory to hand it straight on.
     *
     * **One refresh at a time.** Rotation invalidates the token it was given, and a token presented a
     * second time revokes its whole family — which is the server telling a thief from an owner, and
     * cannot tell two windows of this app apart from one. Two refreshes sent at once carry the same
     * cookie, so the second signs the installation out. Two windows opening together can do that; so
     * can the Android app's background pass beside its window (ADR 0211). Waiting behind the first is
     * what makes the second carry the cookie the first was answered with.
     *
     * **The session this machine remembers does not queue** (ADR 0002). It presents no cookie and
     * rotates nothing, so it has nothing to wait for — and it waited anyway: a reload while the last
     * refresh was stuck on a network that neither answers nor refuses (a captive portal, Wi-Fi with
     * no VPN) was a blank window for as long as that refresh took to time out, measured at 5 s,
     * with this machine holding everything it needed to be let in at once.
     */
    private async proxy(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
        if (request.method !== "POST" || url.pathname !== "/api/auth/refresh") {
            return forward(this.ctx, request, response, url);
        }
        if (
            request.headers[copyFirstHeader] === "1" &&
            this.options.session.serverUrl() &&
            // Where there is a copy to be offline with; see the same condition in `forward`.
            this.options.store !== undefined &&
            answerRefreshOffline(this.ctx, response, true)
        ) {
            return;
        }
        const previous = this.refreshing;
        let release!: () => void;
        this.refreshing = new Promise<void>((resolve) => (release = resolve));
        // Bounded: a refresh that never finishes must not hold every later one for ever. Just over how
        // long one may go on upstream after the window was answered without it (`late-refresh.ts`).
        await Promise.race([
            previous,
            new Promise((resolve) => setTimeout(resolve, refreshOutlivesMs + 5_000).unref())
        ]);
        try {
            await forward(this.ctx, request, response, url);
            // The window has its answer; the next refresh still waits for the cookie this one is owed.
            await this.ctx.settlingRefresh;
        } finally {
            release();
        }
    }

    /** The access token the window last used ({@link OriginContext.bearer}), or undefined. */
    lastBearer(): string | undefined {
        return this.ctx.bearer;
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
        return this.ctx.reach.seemsOffline();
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
     *
     * Storing is the difference between this and {@link peek}, and it is a whole method rather than a
     * flag because it spent a release as one. `warm(path, { keep: false })` was wired into the walk as
     * `warm: (path) => attachedTo.warm(path)`, which drops the second argument, typechecks — a
     * narrower function is assignable — and silently kept every answer the caller had asked it not to.
     * An argument that can be forgotten was forgotten; a method that must be supplied cannot be.
     */
    async warm(path: string): Promise<WarmedResponse | undefined> {
        return fetchUpstream(this.ctx, path, true);
    }

    /**
     * Asks the server for one launch read and keeps the answer (ADR 0135), saying whether it moved.
     *
     * Conditional on what is held, so the check the gateway makes on every connection is a `304` of a
     * few hundred bytes per read when nothing has changed — which is nearly always. `false` for an
     * answer that could not be had: the stored one stands, and so does whatever a window drew from it.
     */
    async refreshLaunchRead(read: LaunchRead): Promise<boolean> {
        const path = launchReads[read];
        const before = this.options.store?.get(path, { touch: false });
        const answer = await this.warm(path).catch((error: unknown) => {
            this.options.log.debug({ err: error, read }, "could not refresh a launch read");
            return undefined;
        });
        if (!answer || answer.status !== 200) {
            return false;
        }
        return before?.status !== 200 || !before.body.equals(answer.body);
    }

    /**
     * The same fetch, kept by nobody.
     *
     * For the two answers the walk wants the *bytes* of rather than the response. A CRDT snapshot
     * goes into the local peer, and nothing ever reads `/api/containers/:id/crdt` out of the cache —
     * the shell asks for documents over the socket — so kept as well it would be a second copy of
     * every document on the instance, base64 and a third larger than the one that is actually read.
     * The change feed is worse than that: a held answer to "what has changed since" is not a stale
     * version of the truth, it is a lie with the right shape.
     */
    async peek(path: string): Promise<WarmedResponse | undefined> {
        return fetchUpstream(this.ctx, path, false);
    }

    /**
     * Keeps a body the caller already has, under the URL a client would have fetched it from.
     *
     * One request answers several: a listing carries whole container rows, in the same shape the
     * single-container route returns, so the walk can fill `/api/containers/<id>` for a page of
     * children without asking for any of them again. That is a third of its requests.
     */
    keep(path: string, contentType: string, body: Buffer, encoding?: StoredEncoding): void {
        const store = this.options.store;
        if (!store || this.options.session.policy().mode === "nothing") {
            return;
        }
        store.putAsync(path, { status: 200, contentType, body, encoding }).catch((error: unknown) => {
            this.options.log.warn({ err: error, path }, "could not keep a response");
        });
        // Only bytes that are the answer itself. A zstd frame is a file the server compressed, never a
        // listing the projection could read, and parsing it would only fail.
        if (encoding !== "zstd") {
            this.options.projection?.absorb(contentType, body, path);
        }
    }

    /** What the copy holds for a path, so a walk can skip fetching what it already has. */
    held(path: string): { body: Buffer; fetchedAt: number } | undefined {
        const row = this.options.store?.get(path);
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
        return this.options.store?.has(path) ?? false;
    }

    /**
     * {@link holds}, for a set of paths, in one question.
     *
     * The file copy's sweep asks this about every file the copy has ever been told about, on every
     * welcome frame. See `LocalStore.holdsAll`.
     */
    holdsAll(paths: readonly string[]): Set<string> {
        return this.options.store?.holdsAll(paths) ?? new Set<string>();
    }

    /**
     * The one WebSocket, let in by the launch secret like everything else and then handed on
     * (`origin/socket.ts`). Refused, by destroying it, without the secret.
     */
    private async upgrade(request: IncomingMessage, socket: Socket, head: Buffer): Promise<void> {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        if (!this.addressedHere(request) || !this.carriesSecret(request)) {
            socket.destroy();
            return;
        }
        await joinSocket(this.ctx, request, url, socket, head);
    }
}

/** Listens on loopback at `port`; rejects with the server's error when it cannot bind there. */
function listenOn(server: Server, port: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => {
            server.removeListener("error", reject);
            resolve();
        });
    });
}
