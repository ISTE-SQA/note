import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { performance as perf, type EventLoopUtilization } from "node:perf_hooks";
import { connect as connectTcp, type Socket } from "node:net";
import { Readable } from "node:stream";
import { randomBytes } from "node:crypto";
import { URL } from "node:url";
import { connectVerified } from "./tls/verify.js";
import {
    acceptsEncodingHeader,
    blobContentDisposition,
    childrenQuerySchema,
    createUploadRequestSchema,
    decodeBase64,
    idSchema,
    isContentHashed,
    launchReads,
    match,
    updateBlobRequestSchema,
    updateContainerRequestSchema,
    type LaunchRead,
    type RouteName,
    type UploadTicket
} from "@note/protocol";
import type { Logger } from "./logger.js";
import { isOfflineToken, offlineTokenPrefix, type Session } from "./session.js";
import { carriedBySocket, type UpstreamCaller } from "./sync/upstream-calls.js";
import type { ShellSource } from "./shell-source.js";
import { servedFromCopy, whyUnavailable } from "./store/offline.js";
import type { LocalStore } from "./store/store.js";
import type { StoredEncoding } from "@note/compression";
import type { Outbox } from "./store/outbox.js";
import type { LocalSearch } from "./store/search.js";
import type { OfflineContainers } from "./store/containers.js";
import type { ContainerModel } from "./store/model.js";
import { contentPath, rowPath, UploadRefused, type LocalUploads } from "./store/uploads.js";
import { setupHtml, setupPolicy, setupScript, type SetupDefaults } from "./setup-page.js";
import { answerRange } from "./byte-range.js";
import { watchLoopStalls, type LoopStalls } from "./loop-stalls.js";
import { newRequestCost, requestCost, type RequestCost } from "./request-cost.js";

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
 * - `connect-src 'self'` (D4) stays literally true, so plugin isolation in the desktop app is the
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

/**
 * How big a response may be and still be kept.
 *
 * Storing one means holding it in memory on the way past, because the store takes a buffer and the
 * proxy streams. A 500 MB attachment through a 64 MB window is streamed and not stored, which is the
 * right trade for the one case it costs anything: the thing you cannot read offline is a video you
 * have watched once.
 */
const storableBytes = 64 * 1024 * 1024;

/** How far back before a request's arrival `Server-Timing: prior` looks. See `LocalOrigin.markTiming`. */
const PRIOR_MS = 2_000;

/** Answers that say so, rather than pretending the server said them. */
export const offlineHeader = "x-note-offline";

/**
 * A read the window will draw from the copy at once and then ask the server again (ADR 0135).
 * Sent by the shell on roots, children, by-id, batch and the two body reads; a server ignores it.
 */
export const copyFirstHeader = "x-note-copy-first";

/** On an answer given out of the copy ahead of the server — not offline, just early. */
export const fromCopyHeader = "x-note-from-copy";

/**
 * The reads {@link copyFirstHeader} may be answered for: what the sidebar and a lookup ask (ADR
 * 0135), plus the two a plugin view drawing a list of mirrored text asks (ADR 0135) — a RocketChat
 * transcript is a level of children and then the bodies of everything on it.
 */
const copyFirstRoutes = new Set<RouteName>([
    "container",
    "containerRoots",
    "containerChildren",
    "containerBatch",
    "containerContent",
    "containerContents"
]);

/**
 * The reads answered early out of the **response cache** rather than from rows (ADR 0002).
 *
 * Every one of them is a route whose URL is the whole question — no ids in a query string, nothing
 * assembled at render time — so the body the last online launch stored under that URL answers the
 * same question the shell is asking now. `store/offline.ts` already classifies all of them `copy` for
 * the offline case; this is the same answer, given while the server is there and asked again behind.
 *
 * They are what stands between a window that is drawn and one that is a skeleton: no pane can mount
 * without the plugin registry, and the pane area is a skeleton until the workspaces land.
 */
/**
 * The launch reads' paths (ADR 0135), which the copy answers once and the gateway keeps level. Exact
 * paths rather than routes: `/api/container-types?parentType=…` is the same route and a different
 * question, and one nobody refreshes.
 */
const launchReadPaths = new Set<string>(Object.values(launchReads));

const storedCopyFirstRoutes = new Set<RouteName>([
    "pluginRuntime",
    "viewGroups",
    "containerTypes",
    "containerShares",
    "notifications",
    "notificationMutes"
]);

/**
 * The policy a file's bytes carry, whoever is answering for them (M2, the 2026-09-08 protocol
 * review).
 *
 * `GET /api/blobs/:id/content` sends `content-security-policy: sandbox; default-src 'none'` and
 * `x-content-type-options: nosniff` on every response, and `blobs/service.ts` says out loud what
 * they are holding up: the inline allowlist keeps `image/svg+xml` on it, because an SVG is how
 * avatars and diagrams are drawn and an `<img>` never executes one — while a *navigation* to the
 * same bytes does, and `sandbox` is the only thing standing between that and script running on the
 * origin.
 *
 * The copy kept the status, the content type and the bytes, and replayed exactly those. On this
 * origin that is worse than on the server's: the loopback origin is the one with the preload's
 * bridge on it, and the launch secret is a `SameSite=Strict` cookie by the time any page can
 * navigate anywhere, so it rides along. It went unnoticed while the copy was filled by a
 * rate-limited HTTP walk into a bounded store; ADR 0103 made it every file the account can read,
 * every attachment the mail mirror has ever fetched from a stranger included.
 *
 * So the policy is reattached here rather than stored: it is a fact about what these bytes *are*,
 * not about what some server said, and the copy holds no headers to have kept it in. Scoped to the
 * blob routes because it is a refusal to run anything — a plugin's asset is a module that must.
 *
 * `content-disposition` is not part of the policy. The type is already doing the security half:
 * `openContent` answers `application/octet-stream` for everything outside the allowlist, and with
 * `nosniff` that is a file to save rather than a page to render. The *name* a saved file gets is
 * written where a download is answered (`savedAs`), from the container it was asked through.
 */
function blobPolicy(path: string): Record<string, string> {
    return path.split("?", 1)[0]!.startsWith("/api/blobs/")
        ? { "content-security-policy": "sandbox; default-src 'none'", "x-content-type-options": "nosniff" }
        : {};
}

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
const probePath = "/api/health";
/** How often a whole answer given with the sync socket down may ask whether the server is back. */
const levelCheckEveryMs = 5_000;

/**
 * And the deadline for asking a plugin's service to do something (`POST /api/plugins/:id/rpc`).
 *
 * The platform does not answer one of these until the service has finished, and a service's work is
 * somebody else's server: a page of a chat room's history is a hundred messages written one by one,
 * behind that chat server's rate limiter. So a healthy server routinely says nothing for longer than
 * {@link firstByteMs}, and treating that silence as absence told somebody reading a slow room that they
 * were offline. Just over the platform's own two-minute wait for a service (`registry.ts`), so that the
 * platform's error is what arrives rather than this proxy's guess.
 */
const pluginRpcMs = 130_000;

/**
 * How long the **copy's own** requests may wait for the server to begin answering.
 *
 * Not {@link firstByteMs}, which is about a person waiting on a window. Nobody waits on these, and they
 * are the heaviest reads the platform serves: a hundred containers' text projections — each a plugin
 * composing a mail or a chat room — a hundred documents exported up to an 8 MB budget, a thousand rows
 * of the ACL-scoped first copy. Ten seconds for those, and **including the body**, is what ended first
 * copies over a VPN with "The operation was aborted due to timeout": an 8 MB answer needs more than
 * 800 KB/s to arrive inside it. And the impatient two seconds a window earns after a failure does not
 * apply either, because it is a promise about what a person will sit through.
 */
const walkFirstByteMs = 60_000;
/** And how long an answer that has begun may go silent between two pieces of its body. */
const walkBodyIdleMs = 30_000;
const pluginRpcPath = /^\/api\/plugins\/[^/]+\/rpc$/;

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
 * The two path prefixes the platform's navigation cookies are scoped to: blob reads (ADR 0005) and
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
/** See {@link launchHeader}. */
export const launchCookie = "note_desktop";

/**
 * The routes {@link LocalOrigin.answerFromModel} can answer, named once so that everything else
 * leaves that method before it touches the database. See the comment on the flush inside it.
 */
const containerRoutes = new Set<RouteName>([
    "container",
    "containerRoots",
    "containerChildren",
    "containerBatch",
    "containerText",
    "containerBlobs",
    "blob",
    "blobSource"
]);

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
 * The loopback origin the window loads (ADR 0002): serves the shell, answers `/api/*` out of the
 * local copy or by proxying to the configured server, and holds the session. See the module comment.
 */
export class LocalOrigin {
    private server: Server | undefined;
    /** For `Server-Timing: stalled` — see {@link LocalOrigin.timeRequest}. */
    private stalls: LoopStalls | undefined;
    private readonly secret = randomBytes(24).toString("base64url");

    constructor(private readonly options: OriginOptions) {}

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
        this.stalls ??= watchLoopStalls();
        const server = createServer((request, response) => {
            const cost = newRequestCost();
            cost.background = request.headers["x-note-priority"] === "background";
            this.timeRequest(request, response, cost);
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
        this.stalls?.stop();
        this.stalls = undefined;
        const server = this.server;
        this.server = undefined;
        if (server) {
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    }

    // --- requests ---------------------------------------------------------------------------------

    /**
     * A slow answer, in the log — with where it came from, because that is the whole question.
     *
     * Everything the window loads comes through here: the shell's scripts out of the cache, every
     * `/api/*` read from the server or the copy, each plugin's bundle. A launch that shows a window
     * and then nothing for ten seconds is, more often than not, one of these waiting on a server that
     * is slow, far away, or resolving to an address that never answers — and the renderer's own
     * timeline (`renderer-log.ts`) can say *that* it waited but not *on what*.
     *
     * Two thresholds: during the first two minutes, anything slower than a quarter of a second is a
     * candidate for a slow launch; after that only what a person would notice. Path only — the query
     * of the first navigation carries the launch secret.
     *
     * **And every answer says, in `Server-Timing`, how long it was here** (2026-10-19): `local` from
     * the request arriving to the head going out, and `stalled` for how much of that the event loop
     * was held by something else. Beside `upstream` (the server's share, set in {@link forward}) an
     * exported open can then split a slow read into the network, this machine's own work and this
     * machine being busy — which an answer out of the copy, with no `upstream`, could not say at all.
     */
    private timeRequest(request: IncomingMessage, response: ServerResponse, cost: RequestCost): void {
        const started = performance.now();
        const loop = perf.eventLoopUtilization();
        // Heard as the head goes out, because `writeHead(status, { … })` — which is how the copy's
        // answers are marked — does not always leave its headers where `getHeader` can read them.
        let marked: string | undefined;
        const writeHead = response.writeHead.bind(response) as (...args: unknown[]) => ServerResponse;
        response.writeHead = ((...args: unknown[]) => {
            let headers: Record<string, unknown> | undefined;
            // Raw header pairs are passed through untouched: Node refuses them beside `setHeader`.
            const raw = args.some((arg) => Array.isArray(arg));
            for (const arg of args) {
                if (arg && typeof arg === "object" && !Array.isArray(arg)) {
                    headers = arg as Record<string, unknown>;
                    const names = Object.keys(arg).map((name) => name.toLowerCase());
                    marked = names.includes(offlineHeader)
                        ? "copy, offline"
                        : names.includes(fromCopyHeader)
                          ? "copy"
                          : marked;
                }
            }
            try {
                if (!raw) {
                    this.markTiming(response, headers, started, loop, cost);
                }
            } catch {
                // A timing is never worth an answer.
            }
            return writeHead(...args);
        }) as typeof response.writeHead;
        response.once("close", () => this.logIfSlow(request, response, started, marked));
    }

    /**
     * Logs an answer that took longer than a person would want — a quarter second while launching, a
     * second after — with where it came from: `marked` when the head said so, else what it carries.
     */
    private logIfSlow(
        request: IncomingMessage,
        response: ServerResponse,
        started: number,
        marked: string | undefined
    ): void {
        const ms = Math.round(performance.now() - started);
        const launching = process.uptime() < 120;
        if (ms < (launching ? 250 : 1000)) {
            return;
        }
        const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
        const from =
            marked ??
            (response.getHeader(offlineHeader) !== undefined
                ? "copy, offline"
                : response.getHeader(fromCopyHeader) !== undefined
                  ? "copy"
                  : path.startsWith("/api/")
                    ? "server"
                    : "this machine");
        this.options.log.info(
            {
                method: request.method,
                path,
                status: response.statusCode,
                ms,
                from,
                finished: response.writableFinished,
                sinceLaunchMs: Math.round(process.uptime() * 1000)
            },
            "a slow answer to the window"
        );
    }

    /**
     * The local origin's timings, onto whichever of the two places this answer's headers are:
     *
     * - `local`: from the request reaching this process to its answer starting.
     * - `stalled`: how much of `local` the event loop was held by something else.
     * - `prior` (2026-10-23): how long the loop was held in the {@link PRIOR_MS} before the request
     *   arrived. A request that came in during a stall had already waited that long, outside `local`.
     * - `busy`: how much of `local` the loop spent running anything, this request included. Low
     *   `stalled` with high `busy` is a loop busy with many short pieces of work, none long enough to
     *   count as a stall.
     * - `db` and `db-run`: the request's own database statements, from being asked for to being
     *   answered, and the part of that the database spent running them. The rest is the queue.
     * - `db-ahead`, `db-bg` and `db-bg-max` (2026-11-21): what ran while they queued — other requests'
     *   statements, background ones, and the longest single background one.
     */
    private markTiming(
        response: ServerResponse,
        headers: Record<string, unknown> | undefined,
        started: number,
        loop: EventLoopUtilization,
        cost: RequestCost
    ): void {
        cost.done = true;
        const local = performance.now() - started;
        const metrics: [string, number][] = [
            ["local", local],
            ["stalled", this.stalls?.since(started) ?? 0],
            ["prior", this.stalls?.within(started - PRIOR_MS, started) ?? 0],
            ["busy", perf.eventLoopUtilization(loop).active],
            ["db", cost.db],
            ["db-run", cost.dbRun],
            ["db-ahead", cost.dbAhead],
            ["db-bg", cost.dbBackground],
            ["db-bg-max", cost.dbBackgroundMax]
        ];
        const add = (existing: unknown): string =>
            metrics.reduce(
                (header, [name, ms]) => withTiming(header, name, ms),
                existing as string | string[] | undefined
            ) as string;
        const named = headers && Object.keys(headers).find((name) => name.toLowerCase() === "server-timing");
        if (headers && named) {
            headers[named] = add(headers[named]);
        } else if (headers) {
            headers["server-timing"] = add(response.getHeader("server-timing"));
        } else {
            response.setHeader("server-timing", add(response.getHeader("server-timing")));
        }
    }

    private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");

        if (!opensWithoutSecret(request, url) && !this.authorise(request, response, url)) {
            response.writeHead(403, { "content-type": "text/plain" });
            response.end("Not for you.");
            return;
        }

        if (url.pathname.startsWith("/api/")) {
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
     * this process (ADR 0005 put every byte through the platform, and the desktop app adds one more
     * hop), and buffering one would mean holding a 200 MB file in memory to hand it straight on.
     */
    /** The refresh in flight, which the next one waits behind. See {@link proxy}. */
    private refreshing: Promise<void> = Promise.resolve();

    /**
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
            return this.forward(request, response, url);
        }
        if (
            request.headers[copyFirstHeader] === "1" &&
            this.options.session.serverUrl() &&
            // Where there is a copy to be offline with; see the same condition in `forward`.
            this.options.store !== undefined &&
            this.answerRefreshOffline(response, true)
        ) {
            return;
        }
        const previous = this.refreshing;
        let release!: () => void;
        this.refreshing = new Promise<void>((resolve) => (release = resolve));
        // Bounded: a refresh that never finishes must not hold every later one for ever.
        await Promise.race([previous, new Promise((resolve) => setTimeout(resolve, 20_000).unref())]);
        try {
            await this.forward(request, response, url);
        } finally {
            release();
        }
    }

    /**
     * Answers one `/api/*` request: out of what this machine holds when that is the whole answer, by
     * this machine when there is nothing to try against, and otherwise by the server — whose answer is
     * passed on, checked for an impostor, and kept for next time. Each step is a method below, in the
     * order it is tried; the order is the policy.
     */
    private async forward(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
        const remote = this.options.session.serverUrl();
        if (!remote) {
            answerNotConfigured(response);
            return;
        }

        const target = new URL(url.pathname + url.search, remote);
        const headers = this.upstreamHeaders(request, url);

        const hasBody = request.method !== "GET" && request.method !== "HEAD";
        /*
         * **Path and query, and no rewriting of either.**
         *
         * There used to be a carve-out here: `limit` was stripped from a children listing's key,
         * because the sidebar pages by 200 and three plugin views ask for 500, so the same level
         * was a miss for two callers out of three. It worked and it was a workaround for the shape
         * of the store rather than a fact about the data — and it only ever covered `limit`, never a
         * different order or a title filter, which no key rewriting can reach.
         *
         * Container reads come out of rows now (`store/model.ts`, ADR 0135), where paging, ordering
         * and filtering are `where` clauses over a level the copy holds. What is left keyed by URL is
         * a body whose URL genuinely identifies it — a blob, a plugin's asset — and the listings this
         * store still answers as the model's fallback. The next person to notice that two URLs mean
         * the same thing should reach for the model rather than for a key.
         */
        const path = url.pathname + url.search;
        const store = this.storeFor(request, url);

        if (store && (await this.answerHeldBytes(request, url, response, path, store))) {
            return;
        }
        if (await this.answerFromCopy(request, url, response, path, store)) {
            return;
        }
        if (
            request.headers[copyFirstHeader] === "1" &&
            (await this.answerCopyFirst(request, url, response, path, store))
        ) {
            return;
        }
        if (await this.answerWithoutForwarding(request, url, response, path, store)) {
            return;
        }

        /*
         * **"Has this changed?", when this machine holds the answer.**
         *
         * A read the copy already holds was fetched whole every time: the shell's second, server-side
         * read behind a copy-first answer (ADR 0135) is exactly that, on every room opened and every
         * level expanded, so the copy saved the window the wait and saved the network nothing. The
         * stored answer's entity tag goes up instead, and a 304 is answered out of the store.
         *
         * **The window's own validator never goes up** where there is a store. It came from the
         * window's HTTP cache, which outlives this copy — a server switch, a second account — and a
         * 304 about something the store does not hold would leave the store without it for good.
         */
        const { heldBefore, revalidate } = revalidating(request, path, store, headers);

        await this.afterUploadsItNames(request, url, url.pathname);

        const asked = await this.askUpstream(request, url, response, { target, headers, hasBody, path, store });
        if (!asked) {
            return;
        }
        const { upstream, upstreamMs } = asked;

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

        if (revalidate && heldBefore && store && upstream.status === 304) {
            await this.answerUnchanged(upstream, url, response, path, store, heldBefore, revalidate);
            return;
        }

        await this.relayUpstream(upstream, upstreamMs, url, response, path, store, hasBody);
    }

    /**
     * The headers a forwarded request carries: the window's own, less hop-by-hop ones, the cookie
     * and the host, plus the session's cookie on `/api/auth/*` and the bearer a navigation cannot
     * carry. The if-none-match rewrite is {@link forward}'s, because it depends on the store.
     */
    private upstreamHeaders(request: IncomingMessage, url: URL): Headers {
        const headers = new Headers();
        for (const [name, value] of Object.entries(request.headers)) {
            if (value === undefined || hopByHop.has(name) || name === "cookie" || name === "host") {
                continue;
            }
            headers.set(name, Array.isArray(value) ? value.join(", ") : value);
        }
        optIntoEncoding(headers);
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
         * the whole reason the platform issues the media cookie (ADR 0005) and the download cookie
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
        return headers;
    }

    /**
     * Bytes whose URL names them for good — an upload still on this machine, a content-hashed plugin
     * asset, a content-addressed blob — answered out of the copy whether or not there is a network.
     * True when answered.
     */
    private async answerHeldBytes(
        request: IncomingMessage,
        url: URL,
        response: ServerResponse,
        path: string,
        store: LocalStore
    ): Promise<boolean> {
        // A content-hashed plugin asset cannot have changed, so the cached copy is the answer whether
        // or not there is a network — the same rule `packages/client/public/sw.js` follows, and the
        // reason a plugin bundle is not re-fetched on every launch.
        //
        // **A blob's bytes are the same kind of thing** (ADR 0002). A blob is content-addressed — its
        // id names a sha256, and the platform deduplicates by it — so the bytes behind an id cannot
        // become different bytes. They were fetched over the network on every launch anyway, which is
        // every face in a chat rail and every picture in a document waiting for a round trip to be
        // told what this machine is holding. An `<img src>` cannot carry a header, so there is nothing
        // for the shell to ask for here: this is the answer whenever the copy has it.
        if (await this.answerWaitingUpload(request, url, response, store)) {
            return true;
        }
        if (immutableAsset(url)) {
            const held = store.get(path);
            if (held) {
                this.answerFromStore(path, response, held);
                return true;
            }
        }
        if (immutableBlob(url)) {
            // Opened and decompressed off this thread when it is large: this is the read that serves
            // a PDF or a photo, and doing it here held every window while it happened.
            const held = await store.getAsync(path);
            if (held) {
                // Early, unless this proxy has evidence the server is not there — in which case the
                // honest word for the same bytes is "offline", and the shell shows it. A blob read is
                // never the one that *finds out*, since it no longer touches the network.
                this.answerFromStore(
                    path,
                    response,
                    held,
                    await this.downloadName(url),
                    this.failedAt <= this.reachedAt,
                    rangeOf(request)
                );
                return true;
            }
        }
        return false;
    }

    /**
     * A read this machine can answer in full, answered from the copy while connected (ADR 0135):
     * container reads from the model, the launch reads and a blob's source from what was stored. True
     * when answered.
     */
    private async answerFromCopy(
        request: IncomingMessage,
        url: URL,
        response: ServerResponse,
        path: string,
        store: LocalStore | undefined
    ): Promise<boolean> {
        /*
         * **The copy first, while connected, when the window asks for it** (ADR 0135).
         *
         * On a slow connection a folder that waits for the server is a folder that does not open, on a
         * machine holding every row in it. The shell asks for these reads this way, draws what comes
         * back, and asks again without the header; that second answer is the server's and replaces
         * this one. Anything the copy cannot say in full falls through to the ordinary forward.
         *
         * Both halves of the copy are offered, in the order they are offline: rows first, and then the
         * two body reads, which are composed from this peer's own content documents rather than held
         * as rows (`answerBatched`). A transcript needs the second as much as the first — a page of
         * messages this machine holds, whose text it also holds, and both of them behind the network.
         */
        /*
         * **The copy answers, connected or not, whatever it can answer in full** (ADR 0135).
         *
         * It is kept level by the push — rows as they change, documents as they settle, a catch-up on
         * every connection — and a window is told of every change once the copy has it (the
         * gateway). So a read it can answer whole is answered here and that is the answer: no second
         * read behind it, and no wait on the network for something this machine holds. What it
         * cannot answer whole — a level never listed, an id it does not hold, a document it has
         * never had — goes to the server, and what comes back is written down for next time.
         *
         * A shell from before ADR 0135 still sends {@link copyFirstHeader}, and is answered below the
         * way it expects: marked, so it asks again, and partial where the offline answer is partial.
         */
        if (
            request.headers[copyFirstHeader] === "1" ||
            (request.method ?? "GET") !== "GET" ||
            !this.carriesThisSession(request)
        ) {
            return false;
        }
        const route = match("GET", url.pathname) as RouteName | undefined;
        if (
            copyFirstRoutes.has(route as RouteName) &&
            ((await this.answerFromModel(request, url, response, false, true)) ||
                this.answerBatched(request, url, response, false, true))
        ) {
            this.keepTheCopyLevel();
            return true;
        }
        /*
         * **The launch reads, the same way** (ADR 0135). The registry, the container types, the
         * saved workspaces and the shares, out of what was stored under their URLs. The gateway
         * keeps those level: it checks each on every connection, and refreshes one before it
         * passes on the frame that says it moved (`refreshLaunchRead`). One that was never stored
         * goes to the server below and is stored on the way back.
         */
        if (launchReadPaths.has(path)) {
            const held = store?.get(path);
            if (held && held.status === 200) {
                this.options.log.debug({ route }, "answered a launch read from the copy");
                this.answerFromStore(path, response, held, {}, "whole");
                this.keepTheCopyLevel();
                return true;
            }
        }
        /*
         * **What a file is a picture of, the same way** (ADR 0135).
         *
         * The walk fetches this beside every blob's bytes and every answer that passes through is
         * kept (`store/offline.ts`), so the copy holds the server's own sentence for nearly every
         * attachment — and while connected it was asked again anyway. A chat transcript holds its
         * rows back until each message's files are known, so on a phone that was a round trip in
         * front of every room with a picture in it, on every open.
         *
         * A source is trusted while this copy still holds it. The copy is what this account may
         * read, and a container deleted or taken out of reach is forgotten here, so a kept answer
         * naming one that is gone is asked again rather than drawn as an embed nobody can open.
         * `null` is kept as said: it moves only when the account gains a share, and the walk lets
         * go of those answers then (`Backfill.settleShares`).
         */
        if (route === "blobSource") {
            const held = store?.get(path);
            if (held && held.status === 200 && (await this.sourceStillHeld(held.body))) {
                this.options.log.debug({ route }, "answered a blob's source from the copy");
                this.answerFromStore(path, response, held, {}, "whole");
                this.keepTheCopyLevel();
                return true;
            }
        }
        return false;
    }

    /**
     * The answers a shell from before ADR 0135 asks for with {@link copyFirstHeader}: the remembered
     * session, the container reads and the stored launch reads, marked so that it asks again. True
     * when answered.
     */
    private async answerCopyFirst(
        request: IncomingMessage,
        url: URL,
        response: ServerResponse,
        path: string,
        store: LocalStore | undefined
    ): Promise<boolean> {
        /*
         * **The session this machine remembers, ahead of the server** (ADR 0002).
         *
         * Everything above is a read the window makes *after* it is let in, and it is not let in
         * until this answers: the router awaits the refresh before it renders a route, so a slow
         * one is a blank window with a copy of everything sitting behind it. Answered from here
         * the app is up at once and **behaves exactly as it does offline** — which is what it is,
         * until the shell's own second call comes back with a session the server issued.
         */
        if (
            request.method === "POST" &&
            url.pathname === "/api/auth/refresh" &&
            // Only where there is a copy to be offline *with*. An installation without one — no
            // keyring, so no store and no rows — would let the window in and then have nothing to
            // answer it with, which is a blank window with a spinner instead of a blank window.
            // `this.options.store`, not the `store` above: that one is deliberately refused for
            // `/api/auth/*`, because a session is the one thing a cache must not answer for.
            this.options.store !== undefined &&
            this.answerRefreshOffline(response, true)
        ) {
            return true;
        }
        const route = match("GET", url.pathname) as RouteName | undefined;
        if (
            copyFirstRoutes.has(route as RouteName) &&
            ((await this.answerFromModel(request, url, response, true)) ||
                this.answerBatched(request, url, response, true))
        ) {
            return true;
        }
        /*
         * **The launch reads, out of the response cache** (ADR 0002).
         *
         * These are the handful whose URL *is* the question — the plugin registry, the saved
         * workspaces, the container types, the shares, the notifications — so what the last
         * online launch stored under that URL is the answer to the same question, and the store
         * has held every one of them for the offline case all along. They were nonetheless
         * fetched over the network on every launch, and between them they are the difference
         * between a window that is drawn and a window that is a skeleton with no panes in it.
         *
         * Only a shell from before ADR 0135 asks this way now; a newer one asks once, without the
         * header, and is answered whole above.
         */
        if (storedCopyFirstRoutes.has(route as RouteName)) {
            const held = store?.get(path);
            if (held && held.status < 400) {
                this.options.log.debug({ route }, "answered a launch read from the store, ahead of the server");
                this.answerFromStore(path, response, held, {}, true);
                return true;
            }
        }
        return false;
    }

    /**
     * What is answered by this machine rather than forwarded: anything carrying a token this process
     * invented, and the writes this machine takes on when there is nothing to send them to. True
     * when answered.
     */
    private async answerWithoutForwarding(
        request: IncomingMessage,
        url: URL,
        response: ServerResponse,
        path: string,
        store: LocalStore | undefined
    ): Promise<boolean> {
        /*
         * **A token this process invented never leaves this machine** (ADR 0002).
         *
         * The window holds one whenever it was let in without a server — offline, or in the moment
         * before the real refresh comes back. Forwarding it would be authenticating with a string we
         * made up: the server answers 401, the shell refreshes and retries, and a second 401 is a
         * `clearSession()` and the sign-in page. A launch that painted instantly would sign the user
         * out for the sin of being quick.
         *
         * So a request carrying one is answered the way it would be with no server at all: out of the
         * copy, or with the 503 that says which of those two things went wrong. That *is* offline, and
         * it lasts exactly as long as the real refresh takes.
         */
        /*
         * **Except the probe, which is the way out of this.**
         *
         * `/api/health` needs no credential — the platform answers it before it looks at one — and it
         * is the only request a settled window makes. Answering it here means an app that started
         * with no server can never find out that there is one: the window holds a placeholder, so
         * every request is answered from the copy, so nothing ever reaches the network, so the
         * placeholder is never traded and the app never dials. Offline for ever, with the server up,
         * and a rail dot that says so. Forwarding this one costs nothing that the rule above is
         * protecting against: a public route cannot answer 401, so there is no refusal to mistake for
         * a dead session.
         */
        /*
         * **The writes as well as the reads.** This branch used to go straight to
         * `answerWithoutServer`, which holds the read paths only, so the three write paths below were
         * never reached with an invented token: a page made or a message sent in a window that had
         * been let in offline was a 503 saying it had been queued, with nothing in the outbox (ADR
         * 0042 not holding). They are run here with the network attempt switched off rather
         * than forwarded, because forwarding is exactly what the rule above forbids.
         */
        if (url.pathname !== probePath && isOfflineToken(bearerOf(request))) {
            if (
                (await this.takeUpload(request, url, response, false)) ||
                (await this.deferIfSend(request, url, response, false)) ||
                (await this.structureOffline(request, url, response, false)) ||
                (await this.layoutOffline(request, url, response, false)) ||
                (await this.safetyOffline(request, url, response, false))
            ) {
                return true;
            }
            await this.answerWithoutServer(request, url, response, path, store);
            return true;
        }

        // A file, taken here and delivered from here (ADR 0227): the ticket from the server when there
        // is one, the bytes always into the copy and the outbox.
        if (await this.takeUpload(request, url, response, true)) {
            return true;
        }

        // A send with nowhere to send it. Written down and answered as accepted, because it has
        // been — by this machine, which will finish the job (ADR 0042).
        const deferred = await this.deferIfSend(request, url, response, true);
        if (deferred) {
            return true;
        }

        // Structure with no server (ADR 0042): making, renaming, moving and deleting a container.
        // Same shape as the send above — tried against the network first, and answered here only
        // when there is nothing to try.
        if (await this.structureOffline(request, url, response, true)) {
            return true;
        }

        // A saved workspace opened, closed, renamed or refiled with no server (ADR 0008, 0042). Same
        // shape again: the network first, then this machine's own copy plus the queue.
        if (await this.layoutOffline(request, url, response, true)) {
            return true;
        }

        // A file marked safe, or unsafe again, with no server (§7.2, ADR 0042). The same shape once
        // more: the server when there is one, and otherwise the copy's row changed and the call queued.
        if (await this.safetyOffline(request, url, response, true)) {
            return true;
        }
        return false;
    }

    /**
     * The request itself, on the app's socket or over `fetch`, abandoned if no first byte arrives in
     * time. Undefined when it failed, in which case the window has already been answered without the
     * server.
     */
    private async askUpstream(
        request: IncomingMessage,
        url: URL,
        response: ServerResponse,
        ask: { target: URL; headers: Headers; hasBody: boolean; path: string; store: LocalStore | undefined }
    ): Promise<{ upstream: Response; upstreamMs: number } | undefined> {
        const { target, headers, hasBody, path, store } = ask;
        let upstream: Response;
        let upstreamMs = 0;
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
        const asked = performance.now();
        try {
            /*
             * **A container operation goes on the app's socket** (ADR 0138), and only one that is not:
             * a file, a setting, a sign-in. The body of such a call is a small JSON document and is
             * read whole first, because a frame carries a value and not a stream — and kept, so the
             * same bytes go over `fetch` if the socket declines the call.
             */
            const viaSocket = this.options.upstream && carriedBySocket(request.method ?? "GET", url.pathname);
            const held = viaSocket && hasBody ? await collect(request) : undefined;
            upstream =
                (viaSocket
                    ? await this.options.upstream!(request.method ?? "GET", url, headers, held, giveUp.signal)
                    : undefined) ??
                (await fetch(target, {
                    method: request.method,
                    headers,
                    body: held
                        ? new Uint8Array(held)
                        : hasBody
                          ? (Readable.toWeb(request) as ReadableStream<Uint8Array>)
                          : undefined,
                    // Required by undici whenever the body is a stream: we are not waiting for the
                    // response before finishing the request.
                    ...(hasBody && !held && { duplex: "half" }),
                    redirect: "manual",
                    signal: giveUp.signal
                }));
            this.reached();
            upstreamMs = performance.now() - asked;
        } catch (error) {
            // Noted before anything is answered, because everything below this line is a way of
            // coping with it and none of them is a place a caller would think to look. See
            // {@link LocalOrigin.seemsOffline}.
            this.failed(url, deadline, error);
            await this.answerWithoutServer(request, url, response, path, store, error);
            return undefined;
        } finally {
            clearTimeout(waiting);
        }
        return { upstream, upstreamMs };
    }

    /** A 304 to the store's own entity tag, answered with the body the store held before asking. */
    private async answerUnchanged(
        upstream: Response,
        url: URL,
        response: ServerResponse,
        path: string,
        store: LocalStore,
        heldBefore: NonNullable<ReturnType<LocalStore["get"]>>,
        revalidate: string
    ): Promise<void> {
        await upstream.body?.cancel();
        store.revalidated(path);
        const unchanged: Record<string, string> = {};
        upstream.headers.forEach((value, name) => {
            if (!hopByHop.has(name) && !decodedAway.has(name) && name !== "set-cookie") {
                unchanged[name] = value;
            }
        });
        response.writeHead(200, {
            // A 304 carries no `content-disposition`, and a download replayed without one is
            // nameless (`downloadName`).
            ...(await this.downloadName(url)),
            ...unchanged,
            "content-type": heldBefore.contentType,
            etag: revalidate,
            ...blobPolicy(path)
        });
        response.end(heldBefore.body);
    }

    /**
     * The server's answer, passed on as it arrives — less what must not reach the window — and, when
     * it is worth keeping or tells this machine who is signed in, collected and written down after
     * the last byte.
     */
    private async relayUpstream(
        upstream: Response,
        upstreamMs: number,
        url: URL,
        response: ServerResponse,
        path: string,
        store: LocalStore | undefined,
        hasBody: boolean
    ): Promise<void> {
        const out = relayedHeaders(upstream);
        const setCookie = upstream.headers.getSetCookie?.() ?? [];
        if (setCookie.length > 0) {
            this.options.session.absorbCookies(setCookie);
        }

        // How much of this request was the server's, beside the server's own `app` (`transport.ts`):
        // the window's resource timing reads both, so an exported open can tell this machine's time
        // from the network's from the server's (`open-trace.ts`, 2026-10-15).
        out["server-timing"] = withTiming(out["server-timing"], "upstream", upstreamMs);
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
        // A blob's flag, changed, used to be read in passing here as well; it has a path of its own
        // now, which reads the answer the same way ({@link LocalOrigin.safetyOffline}).
        if (!keeping && !learning) {
            await Readable.fromWeb(upstream.body as never).pipe(response);
            return;
        }

        // Streamed *and* collected, up to the point where collecting stops being reasonable. The
        // client is never made to wait for the store: the bytes go out as they arrive and what was
        // gathered is written after the last one.
        const body = await streamCollecting(upstream.body as unknown as AsyncIterable<Uint8Array>, response);
        if (!body) {
            return;
        }
        const contentType = upstream.headers.get("content-type") ?? "application/octet-stream";
        if (learning) {
            this.learnUser(body);
        }
        if (keeping && store) {
            // Off this thread when it is large (`LocalStore.putAsync`): the window already has these
            // bytes, and the copy having them a few milliseconds later changes nothing it can see.
            store
                .putAsync(path, {
                    status: upstream.status,
                    contentType,
                    body,
                    etag: upstream.headers.get("etag") ?? undefined
                })
                .catch((error: unknown) => {
                    this.options.log.warn({ err: error, path }, "could not keep a response");
                });
            // And into the projection, from the same bytes rather than by reading the row back: the
            // store seals what it keeps, and this would otherwise unseal every response it just wrote.
            this.options.projection?.absorb(contentType, body, path);
        }
    }

    /** Takes the signed-in user out of a session answer into the session file; a body that is not JSON is left. */
    private learnUser(body: Buffer): void {
        try {
            this.options.session.rememberUser((JSON.parse(body.toString("utf8")) as { user?: unknown }).user);
        } catch {
            // A session answer that is not JSON is the server's business, not this proxy's.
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
        // never seen has no cached answer — so it has an index of its own (ADR 0041).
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

        // Containers, out of rows rather than out of the URL they arrived on (ADR 0135). First,
        // because a level held as rows answers any paging of itself and a stored page answers only
        // the paging it was fetched in; and falling through, because the cache may still hold a URL
        // the model has no rows for.
        if (await this.answerFromModel(request, url, response)) {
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
            this.answerFromStore(path, response, held, await this.downloadName(url), false, rangeOf(request));
            return;
        }

        /*
         * **The same bytes, asked for with `&download=1`.**
         *
         * The copy is keyed by the URL the shell asked with, and Save asks with one more parameter
         * than the viewer does (`lib/blobs.ts`, `blobContentUrl`). Nothing writes that key — the
         * push and the walk both store the plain one — so Save on a fully copied file was a 503
         * beside a preview that had just drawn the very same object.
         *
         * The parameter does not change the bytes. It changes what the *server* puts in
         * `content-disposition`, which is a header this can write for itself.
         */
        if (store && (await this.answerDownloadFromPlain(request, url, response, path, store))) {
            return;
        }

        // The batched reads, composed from rows this machine holds under other keys. See
        // {@link OfflineContainers.batch} for why a stored response can never answer them.
        if (this.answerBatched(request, url, response)) {
            return;
        }

        /*
         * **Which of the three this is** (ADR 0107).
         *
         * One 503 used to mean all of: this route has no offline implementation and should have one;
         * this route has one and this URL was never copied; and this route can never be answered here.
         * Nothing could tell them apart — not the shell, not a person reading a report — which is how
         * "Everything" shipped twice with no documents in it and looked, from every angle available,
         * like a copy that had finished. `store/offline.ts` is the table that decides, and it is
         * exhaustive over the catalogue, so a route added to the platform is classified or this
         * package does not compile.
         */
        const route = match(request.method ?? "GET", url.pathname);
        const copyable = servedFromCopy(route);
        this.options.log.debug(
            { err: error, path, route, copyable },
            copyable ? "no server, and the copy does not hold this" : "no server, and this needs one"
        );
        // `copyable` so the shell can tell a gap in the copy from something that was never going to
        // work here: "it has not been copied yet" and "this needs the server" are different
        // sentences to put in front of somebody, and only one of them is worth waiting on.
        this.answerJson(response, 503, offlineError(whyUnavailable(route), { copyable }));
    }

    /**
     * Answers a `&download=1` read from the bytes the copy holds under the plain URL, named for
     * saving. False when the URL is not such a read or the copy holds no such bytes.
     */
    private async answerDownloadFromPlain(
        request: IncomingMessage,
        url: URL,
        response: ServerResponse,
        path: string,
        store: LocalStore
    ): Promise<boolean> {
        const plain = withoutDownload(url);
        if (!plain) {
            return false;
        }
        let bytes: ReturnType<LocalStore["get"]> | undefined;
        try {
            bytes = store.get(plain);
        } catch (storeError) {
            this.options.log.warn({ err: storeError, path: plain }, "the local copy could not be read");
        }
        if (bytes) {
            this.options.log.debug({ path }, "answered a download from the copy's own bytes");
            this.answerFromStore(plain, response, bytes, await this.savedAs(url), false, rangeOf(request));
            return true;
        }
        return false;
    }

    /**
     * Container reads, answered from the model (ADR 0135, superseding the container half of 0041).
     *
     * Every route here used to be `copy`, and each of them was wrong in the same way: the copy is
     * keyed by the URL the shell asked with, and the URL a container read arrives on is decided by
     * the *caller* rather than by the answer. The sidebar pages a level by 200 and three plugin views
     * page the same level by 500; a batch read names its subjects in the query string, so no walk can
     * have fetched a URL any later render asks with; and a listing could only ever be handed back in
     * the pages it happened to be fetched in. Rows have none of those properties.
     *
     * **Every refusal here falls through** rather than answering. That is the whole discipline of the
     * method: `undefined` from the model means "this machine cannot say", the response cache is asked
     * next, and only then does the 503 with `copyable` on it get written. Answering an empty listing,
     * an empty batch or a null blob source instead would be this process asserting something about
     * the instance that it is in no position to know — the same mistake `answerBatched` documents.
     *
     * The query is parsed with the platform's own `childrenQuerySchema`, so the question the model is
     * asked is the question the server would have been asked, defaults and coercions included.
     */
    private async answerFromModel(
        request: IncomingMessage,
        url: URL,
        response: ServerResponse,
        ahead = false,
        /** Only an answer that is the whole of what the server would say (ADR 0135). */
        whole = false
    ): Promise<boolean> {
        const model = this.options.model;
        if (!model || (request.method ?? "GET") !== "GET") {
            return false;
        }
        /*
         * **Settled before it is read, or the model answers with yesterday's level.**
         *
         * The projection batches on a 750 ms timer, because PGlite is single-connection and a write
         * per response would put the database on the critical path of every request the shell makes.
         * That was free while it only fed search — nobody notices an index that is a second behind —
         * and stopped being free the moment it started answering *reads*.
         *
         * What it looked like: a pass finishes, the window reloads, and the sidebar draws the level
         * as it was before the pass, because the rows for it were still in the queue. Measured in
         * `e2e-offline` — the listing was answered 320 ms before the drain that would have put the
         * new container in it — and it is not a test artefact: the walk finishing and the window
         * asking are always this close together, and the response cache never had the problem
         * because `store.put` is synchronous.
         *
         * **After the route is known, not before**, which is the whole of the placement.
         *
         * It was the first thing this method did, and that put a wait on a single-connection database
         * in front of *every* offline GET — a plugin's JavaScript, a blob's bytes, an avatar — none of
         * which this method goes on to answer. With a walk running, those flushes are thousands of
         * queued rows deep and serialised behind each other, so a plugin bundle's dynamic import
         * timed out and the shell reported the plugin as broken. It read as flakiness because it is
         * one: which request lost depended on where the walk had got to, and `e2e-offline` failed a
         * different pair of specs on each run.
         */
        // `match` answers with the route's name and not its parameters; every pattern below puts the
        // id in the fourth segment of the path.
        const route = match("GET", url.pathname);
        if (!containerRoutes.has(route as RouteName)) {
            return false;
        }
        // Not for an answer ahead of the server: the server's answer is on its way to replace it, and a
        // flush behind a catch-up's rows is exactly the wait an early answer exists to avoid.
        // Nor for a whole answer: the rows that keep the copy level are written as they arrive, and
        // what the flush would add is only this window's own earlier reads.
        if (!ahead && !whole) {
            await this.options.projection?.flush();
        }
        // The model binds these to `uuid` columns, and PGlite throws on a string that is not one. That
        // throw left this method outside the `try` that guards the store fallback and reached the
        // server's catch-all: a 502 with no offline header, which reads to the shell as the *server*
        // having answered. A malformed id is nothing the model holds, so it is no id at all here and
        // the branch that wanted one falls through like a miss. (`roots` and `batch` put a word in
        // that segment; neither reads `id`.)
        const segment = url.pathname.split("/")[3];
        const id = segment && idSchema.safeParse(segment).success ? segment : undefined;

        const body = await this.readModel(model, route as RouteName, id, url, whole);
        return body !== undefined && this.answeredJson(response, route, whole ? "whole" : ahead, body);
    }

    /**
     * What the model says to one container read, or undefined when that is not an answer: a miss, a
     * query the platform would refuse, or — for a whole answer — less than the server would say.
     */
    private async readModel(
        model: ContainerModel,
        route: RouteName,
        id: string | undefined,
        url: URL,
        whole: boolean
    ): Promise<unknown> {
        if (route === "containerRoots") {
            /*
             * The tops of the trees, from rows rather than from the body the last online launch
             * happened to leave in the cache. It was the last container read still keyed by its URL,
             * and it only worked because that URL has no query string — a coincidence, not a design,
             * and one that answered a rename or a new share with whatever was true last time.
             */
            const owner = this.options.session.user()?.id;
            const roots = await model.roots(owner);
            // A copy without this account's own root is a young one, or somebody else's (ADR 0135).
            if (whole && !roots.some((root) => root.ownerId === owner)) {
                return undefined;
            }
            return roots.length > 0 ? roots : undefined;
        }
        if (route === "container" && id) {
            return await model.get(id);
        }
        if (route === "containerChildren" && id) {
            const query = childrenQuerySchema.safeParse(Object.fromEntries(url.searchParams));
            if (!query.success) {
                return undefined;
            }
            return await model.children(id, query.data);
        }
        if (route === "containerBatch") {
            const ids = (url.searchParams.get("ids") ?? "").split(",").filter(Boolean);
            if (!ids.every((each) => idSchema.safeParse(each).success)) {
                return undefined;
            }
            const items = await model.many(ids);
            // An id this copy does not hold may be one it has not been sent yet, rather than one this
            // account may not read — only the server can say which.
            if (whole && items.length < new Set(ids).size) {
                return undefined;
            }
            // Nothing at all is not an answer — see {@link answerBatched}, which says why at length.
            return items.length > 0 ? { items } : undefined;
        }
        if (route === "containerText" && id) {
            return await model.text(id);
        }
        if (route === "containerBlobs" && id) {
            return await model.blobs(id);
        }
        if (route === "blob" && id) {
            // Scoped by the container the shell asked through, exactly as the platform's guard is.
            return await model.blob(id, url.searchParams.get("containerId") ?? undefined);
        }
        return undefined;
    }

    /**
     * Whether a kept `GET /api/blobs/:id/source` answer can still be given: `null`, or a container
     * this copy holds. Anything unreadable is not an answer.
     */
    private async sourceStillHeld(body: Buffer): Promise<boolean> {
        let named: unknown;
        try {
            named = (JSON.parse(body.toString("utf8")) as { containerId?: unknown }).containerId;
        } catch {
            return false;
        }
        if (named === null) {
            return true;
        }
        const model = this.options.model;
        if (typeof named !== "string" || !idSchema.safeParse(named).success || !model) {
            return false;
        }
        return (await model.get(named)) !== undefined;
    }

    /**
     * Answers, and says so — so a call site can be a single `x !== undefined && this.answered…`.
     *
     * The log line is not decoration. Every other way of answering with no server writes one, and
     * without this the only trace of the model in a debug log was the absence of a 503: an
     * investigation could see which requests failed and not which of the two halves of the copy had
     * satisfied the rest.
     */
    private answeredJson(
        response: ServerResponse,
        route: RouteName | undefined,
        ahead: boolean | "whole",
        body: unknown,
        from = "the model"
    ): true {
        this.options.log.debug({ route, ahead }, `answered from ${from}`);
        if (ahead === "whole") {
            // The answer, as the server would give it — and **saying what this process believes about
            // the server**, because the shell takes every response as a report on that (`api.ts`,
            // `answeringOffline`), and an answer that said nothing while offline would read as online.
            response.writeHead(200, {
                "content-type": "application/json",
                ...(this.seemsOffline() && { [offlineHeader]: "1" })
            });
            response.end(JSON.stringify(body));
            return true;
        }
        if (ahead) {
            // Early rather than offline: the window must not conclude the server has gone.
            response.writeHead(200, { "content-type": "application/json", [fromCopyHeader]: "1" });
            response.end(JSON.stringify(body));
            return true;
        }
        this.answerJson(response, 200, body);
        return true;
    }

    /**
     * The three reads whose answer is assembled here rather than replayed (ADR 0059, 0107).
     *
     * `batch` and `contents` name their subjects in the query string, so the URL a view asks with is
     * decided at render time and no walk can have fetched it. `content` is the single-container form
     * of the second, and comes from the same place. All three used to be `copy`, which made them an
     * unconditional 503 on a machine holding every row they asked about — a mail's attachment cards
     * and a whole RocketChat conversation, offline, on a complete copy.
     *
     * Returns whether it answered, so the caller falls through to the honest 503 when there is no
     * `containers` — an installation with no local copy — or the route is something else.
     */
    private answerBatched(
        request: IncomingMessage,
        url: URL,
        response: ServerResponse,
        ahead = false,
        /** Only an answer holding every id asked about (ADR 0135). See {@link answerFromModel}. */
        whole = false
    ): boolean {
        const containers = this.options.containers;
        if (!containers || (request.method ?? "GET") !== "GET") {
            return false;
        }
        const route = match("GET", url.pathname);
        // Rows, in full, come from the model and nowhere else: a batch composed from stored answers
        // is only as fresh as the last time each of them was fetched.
        if (whole && route === "containerBatch") {
            return false;
        }
        if (route === "containerBatch" || route === "containerContents") {
            const ids = (url.searchParams.get("ids") ?? "").split(",").filter(Boolean);
            const answer = route === "containerBatch" ? containers.batch(ids) : containers.contents(ids);
            /*
             * **Nothing at all is not an answer.** A partial one is: the route's own contract is that
             * an id the caller may not read is absent, so a page drawing what this machine has is the
             * shape the shell already handles. But `{ items: [] }` for a set of which *none* is held
             * asserts something this app cannot know — that none of them exist, or that none may be
             * read — when what is true is only that it cannot reach the server. That falls through to
             * the 503, which is the sentence with the right subject in it.
             */
            if (answer.items.length === 0 && ids.length > 0) {
                return false;
            }
            if (whole && answer.items.length < new Set(ids).size) {
                return false;
            }
            this.options.log.debug(
                { path: url.pathname, asked: ids.length, found: answer.items.length, ahead },
                "composed a batched read"
            );
            return this.answeredJson(response, route, whole ? "whole" : ahead, answer, "this machine's own rows");
        }
        if (route === "containerContent") {
            // `/api/containers/:id/content` — `match` answers with the route's name, not its
            // parameters, and the pattern puts the id in the fourth segment.
            const id = url.pathname.split("/")[3];
            const text = id === undefined ? undefined : containers.content(id);
            if (text === undefined) {
                return false;
            }
            return this.answeredJson(response, route, whole ? "whole" : ahead, { text }, "this machine's own rows");
        }
        return false;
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
     * Returns whether it answered, so the early caller can fall through.
     */
    private answerRefreshOffline(response: ServerResponse, early = false): boolean {
        const session = this.options.session;
        const user = session.user();
        const proven = session.provenAt();
        if (!session.refreshCookie() || !user || proven === undefined || Date.now() - proven > offlineSessionFor) {
            if (early) {
                return false;
            }
            this.answerJson(
                response,
                401,
                offlineError("This machine cannot reach the server, and has no session it can continue.", {
                    copyable: false
                })
            );
            return true;
        }
        this.options.log.info(
            { proven: new Date(proven).toISOString(), early },
            early
                ? "let the window in on the session this machine remembers, ahead of the server"
                : "continued the session with no server"
        );
        this.answerJson(response, 200, {
            accessToken: `${offlineTokenPrefix}${randomBytes(18).toString("base64url")}`,
            expiresIn: offlineSessionSeconds,
            user
        });
        return true;
    }

    /**
     * A search over what is here, in the platform's own answer shape so the shell needs no branch.
     *
     * **Every filter the platform's query has**, since ADR 0041: `container` walks a subtree, and the
     * date range and the type list are `where` clauses. Under ADR 0041 the last three were dropped
     * silently and `container` was declined outright, which is what the container search panel had to
     * refuse offline — a filter quietly ignored makes results look like a smaller answer rather than
     * a different question.
     */
    private async answerSearch(url: URL, response: ServerResponse): Promise<void> {
        const container = url.searchParams.get("container");
        const from = url.searchParams.get("from");
        const to = url.searchParams.get("to");
        const createdFrom = url.searchParams.get("createdFrom");
        const createdTo = url.searchParams.get("createdTo");
        try {
            const answer = await this.options.search!.search({
                q: url.searchParams.get("q") ?? "",
                type: url.searchParams.getAll("type"),
                ...(container ? { container } : {}),
                ...(from ? { from } : {}),
                ...(to ? { to } : {}),
                ...(createdFrom ? { createdFrom } : {}),
                ...(createdTo ? { createdTo } : {}),
                limit: Number(url.searchParams.get("limit") ?? 20),
                offset: Number(url.searchParams.get("offset") ?? 0)
            });
            response.writeHead(200, { "content-type": "application/json", [offlineHeader]: "1" });
            response.end(JSON.stringify(answer));
        } catch (error) {
            // The index is a cache of a cache; one that cannot answer is not a reason to hang the
            // request that asked. The shell shows the offline failure it already knows how to show.
            this.options.log.warn({ err: error }, "the local index could not answer a search");
            this.answerJson(
                response,
                503,
                offlineError("There is no server, and this machine's own index could not answer the search.", {
                    copyable: false
                })
            );
        }
    }

    /**
     * **A file, taken by this machine** (ADR 0227): the two calls of an upload (ADR 0005).
     *
     * `POST /api/blobs` asks the server for a ticket when there is one, because the server decides
     * quota and access and its id is good on every version of it; with no server the ticket is made
     * here and queued (`LocalUploads.ticketHere`). `PUT /api/blobs/:id/content` is never forwarded:
     * the bytes go into the copy under the URL they are read from, the `PUT` goes into the outbox, and
     * the window has its answer before a byte has left — which is what makes a pasted picture appear
     * at once rather than after the network has carried it there and back.
     *
     * Nothing changes for an installation that keeps no copy: with no `uploads` both calls go to the
     * server as they always did.
     */
    private async takeUpload(
        request: IncomingMessage,
        url: URL,
        response: ServerResponse,
        tryServer: boolean
    ): Promise<boolean> {
        const uploads = this.options.uploads;
        const method = request.method ?? "GET";
        const route = match(method, url.pathname);
        if (
            !uploads ||
            (route !== "blobCreate" && route !== "blobContentSet") ||
            this.options.session.policy().mode === "nothing"
        ) {
            return false;
        }
        const body = await collect(request);

        if (route === "blobContentSet") {
            await this.takeUploadContent(request, url, response, uploads, body);
            return true;
        }

        let parsed: ReturnType<typeof createUploadRequestSchema.safeParse>;
        try {
            parsed = createUploadRequestSchema.safeParse(JSON.parse(body.toString("utf8")));
        } catch {
            parsed = createUploadRequestSchema.safeParse(undefined);
        }
        const server = tryServer ? this.options.session.serverUrl() : undefined;
        if (server && (await this.ticketFromServer(request, url, response, uploads, { body, parsed, server }))) {
            return true;
        }
        if (!parsed.success) {
            // Nothing to queue: the platform would refuse it, so this says so now rather than later.
            this.answerJson(response, 400, platformError("bad_request", "That is not an upload request."));
            return true;
        }
        this.answerJson(response, 201, uploads.ticketHere(parsed.data));
        return true;
    }

    /** A file's bytes, taken into the copy and the outbox (ADR 0227), or refused as the platform would. */
    private async takeUploadContent(
        request: IncomingMessage,
        url: URL,
        response: ServerResponse,
        uploads: LocalUploads,
        body: Buffer
    ): Promise<void> {
        const blobId = /^\/api\/blobs\/([^/]+)\/content$/.exec(url.pathname)?.[1];
        const containerId = url.searchParams.get("containerId");
        if (
            !blobId ||
            !containerId ||
            !idSchema.safeParse(blobId).success ||
            !idSchema.safeParse(containerId).success
        ) {
            this.answerJson(response, 400, platformError("bad_request", "A file needs a blob and a container."));
            return;
        }
        const contentType = String(request.headers["content-type"] ?? "application/octet-stream");
        try {
            const blob = await uploads.take(blobId, containerId, body, contentType);
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify(blob));
        } catch (error) {
            if (!(error instanceof UploadRefused)) {
                throw error;
            }
            this.answerJson(response, 400, platformError("bad_request", error.message));
        }
    }

    /**
     * An upload request put to the server, whose ticket is remembered beside the window's answer.
     * False when there is no server to put it to, so that the ticket is made here instead.
     */
    private async ticketFromServer(
        request: IncomingMessage,
        url: URL,
        response: ServerResponse,
        uploads: LocalUploads,
        ask: { body: Buffer; parsed: ReturnType<typeof createUploadRequestSchema.safeParse>; server: string }
    ): Promise<boolean> {
        const { body, parsed, server } = ask;
        try {
            const forwarded = await this.forwardJson(request, url, body, server);
            const answer = Buffer.from(await forwarded.arrayBuffer());
            if (forwarded.ok && parsed.success) {
                try {
                    uploads.ticketed(parsed.data, JSON.parse(answer.toString("utf8")) as UploadTicket);
                } catch {
                    // Not a ticket after all; the window gets whatever it was, as it always did.
                }
            }
            const out: Record<string, string> = {};
            forwarded.headers.forEach((value, name) => {
                if (
                    !hopByHop.has(name) &&
                    !decodedAway.has(name) &&
                    name !== "set-cookie" &&
                    name !== "content-length"
                ) {
                    out[name] = value;
                }
            });
            response.writeHead(forwarded.status, out);
            response.end(answer);
            return true;
        } catch {
            // No server. The ticket is made here, below.
        }
        return false;
    }

    /**
     * **A file still on its way, read back from this machine** (ADR 0227).
     *
     * Its bytes are in the copy under the content URL, which the blob shortcut below already answers —
     * but only that exact URL, and the server has nothing at all yet: it answers 404 for a blob whose
     * bytes have not arrived. So the three reads of a waiting file are answered here, ahead of both:
     * its row (what the viewer reads its safety flag off), what it is an export of (nothing — it was
     * just made), and its bytes in any form the shell asks, a download included.
     */
    private async answerWaitingUpload(
        request: IncomingMessage,
        url: URL,
        response: ServerResponse,
        store: LocalStore
    ): Promise<boolean> {
        const uploads = this.options.uploads;
        if (!uploads || !url.pathname.startsWith("/api/blobs/")) {
            return false;
        }
        const route = match("GET", url.pathname);
        const blobId = /^\/api\/blobs\/([^/]+)/.exec(url.pathname)?.[1];
        const containerId = url.searchParams.get("containerId");
        if (!blobId || !containerId || !uploads.isWaiting(blobId)) {
            return false;
        }
        if (route === "blobSource") {
            this.answerJson(response, 200, { containerId: null }, false);
            return true;
        }
        const held =
            route === "blob"
                ? store.get(rowPath(blobId, containerId))
                : route === "blobContent"
                  ? await store.getAsync(contentPath(blobId, containerId))
                  : undefined;
        if (!held) {
            return false;
        }
        const download = route === "blobContent" && url.searchParams.has("download") ? await this.savedAs(url) : {};
        this.answerFromStore(url.pathname + url.search, response, held, download, "whole", request.headers.range);
        return true;
    }

    /**
     * Holds a call that acts on a file until that file is on the server (ADR 0227).
     *
     * A render of the container a picture was just stored in, or a change to a waiting file's safety
     * flag, is work the server does on bytes it does not have yet. Tried once with a delivery in
     * front of it; if the file cannot go, the call goes anyway and the server says what it says,
     * which is no worse than before this existed.
     */
    private async afterUploadsItNames(request: IncomingMessage, url: URL, text: string): Promise<void> {
        const uploads = this.options.uploads;
        const route = match(request.method ?? "GET", url.pathname);
        if (!uploads || (route !== "containerExportCreate" && route !== "blobUpdate")) {
            return;
        }
        const named = uploads.namedIn(text);
        if (named.length > 0 && !this.seemsOffline()) {
            await uploads.deliver(named);
        }
    }

    /**
     * A body already read, forwarded to `server` as `method` (POST unless given) and its answer piped
     * back. False when the server could not be reached, so the caller answers from what this machine has.
     */
    private async pipedFromServer(
        request: IncomingMessage,
        url: URL,
        response: ServerResponse,
        ask: { body: Buffer; server: string; method?: string }
    ): Promise<boolean> {
        try {
            const forwarded = await this.forwardJson(request, url, ask.body, ask.server, ask.method);
            await pipeJson(forwarded, response);
            return true;
        } catch {
            // Answered by the caller, from what this machine has.
        }
        return false;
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
    private async deferIfSend(
        request: IncomingMessage,
        url: URL,
        response: ServerResponse,
        tryServer: boolean
    ): Promise<boolean> {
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
        // Not asked at all when the window holds a token this process invented: that token must never
        // leave this machine, and a request carrying one is offline by definition (ADR 0002).
        //
        // **And not before the files it names** (ADR 0227). A send carrying a picture this machine
        // took a moment ago is read by a service on the server, which needs the bytes there; so the
        // upload goes first, now, and a call it could not go ahead of is not made. With no server the
        // send is queued, which puts it behind the upload in the outbox's own order.
        const uploads = this.options.uploads;
        const named = uploads?.namedIn(body.toString("utf8")) ?? [];
        const ahead = named.length === 0 || (tryServer && (await uploads!.deliver(named)));
        const server = tryServer && ahead ? this.options.session.serverUrl() : undefined;
        // Fell through to the outbox below when it could not be made.
        if (server && (await this.pipedFromServer(request, url, response, { body, server }))) {
            return true;
        }

        if (!outbox.deferrable(match[1]!, action)) {
            this.answerJson(
                response,
                503,
                offlineError("This needs the server, and this machine cannot reach it.", { copyable: false })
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
    private async structureOffline(
        request: IncomingMessage,
        url: URL,
        response: ServerResponse,
        tryServer: boolean
    ): Promise<boolean> {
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
        // Not asked with an invented token, as in `deferIfSend`.
        const server = tryServer ? this.options.session.serverUrl() : undefined;
        if (server && (await this.structureFromServer(request, url, response, { body, server, method, single }))) {
            return true;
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
            return this.createOffline(containers, parsed, response);
        }
        const containerId = single![1]!;
        if (update) {
            return this.updateOffline(containers, containerId, parsed, response);
        }
        if (move) {
            return this.moveOffline(containers, containerId, parsed, response);
        }
        await this.removeOffline(containers, containerId, response);
        return true;
    }

    /**
     * A structural change put to the server, whose answer is the window's; a 404 for a container
     * this copy holds lets go of it. False when there was no server to put it to.
     */
    private async structureFromServer(
        request: IncomingMessage,
        url: URL,
        response: ServerResponse,
        ask: { body: Buffer; server: string; method: string; single: RegExpExecArray | null }
    ): Promise<boolean> {
        const { body, server, method, single } = ask;
        let forwarded: Response | undefined;
        try {
            forwarded = await this.forwardJson(request, url, body, server, method);
        } catch {
            // No server. Answered below, from what this machine has.
        }
        if (forwarded) {
            if (forwarded.status === 404 && single) {
                this.forgetGone(single[1]!);
            }
            await pipeJson(forwarded, response);
            return true;
        }
        return false;
    }

    /** A container made with no server, out of the create request's body. False when it is not one. */
    private async createOffline(
        containers: OfflineContainers,
        parsed: Record<string, unknown>,
        response: ServerResponse
    ): Promise<boolean> {
        const parentId = parsed.parentId;
        const type = parsed.type;
        if (typeof parentId !== "string" || typeof type !== "string") {
            return false;
        }
        const made = await containers.create({
            type,
            parentId,
            title: typeof parsed.title === "string" ? parsed.title : "",
            icon: typeof parsed.icon === "string" ? parsed.icon : null,
            crdt: typeof parsed.crdt === "string" ? decodeBase64(parsed.crdt) : undefined
        });
        this.answerJson(response, 200, made);
        return true;
    }

    /** A container's patch applied to the copy with no server. False when the body is not a patch. */
    private async updateOffline(
        containers: OfflineContainers,
        containerId: string,
        parsed: Record<string, unknown>,
        response: ServerResponse
    ): Promise<boolean> {
        const patch = updateContainerRequestSchema.safeParse(parsed);
        if (!patch.success) {
            return false;
        }
        const changed = await containers.update(containerId, patch.data);
        this.answerJson(
            response,
            changed ? 200 : 503,
            changed ?? offlineError("This machine has no copy of that container.", { copyable: true })
        );
        return true;
    }

    /** A container moved in the copy with no server. False when the body names no parent. */
    private async moveOffline(
        containers: OfflineContainers,
        containerId: string,
        parsed: Record<string, unknown>,
        response: ServerResponse
    ): Promise<boolean> {
        const parentId = parsed.parentId;
        if (typeof parentId !== "string") {
            return false;
        }
        const moved = await containers.move(
            containerId,
            parentId,
            typeof parsed.index === "number" ? parsed.index : undefined
        );
        this.answerJson(
            response,
            moved ? 200 : 503,
            moved ?? offlineError("That move needs the server.", { copyable: false })
        );
        return true;
    }

    /** A container deleted from the copy with no server. */
    private async removeOffline(
        containers: OfflineContainers,
        containerId: string,
        response: ServerResponse
    ): Promise<void> {
        // Delete answers 204, as the platform's route does.
        const gone = await containers.remove(containerId);
        if (gone) {
            response.writeHead(204, { [offlineHeader]: "1" });
            response.end();
        } else {
            this.answerJson(
                response,
                503,
                offlineError("This machine has no copy of that container.", { copyable: true })
            );
        }
    }

    /**
     * **The server says a container this copy holds is not there**, so the copy stops holding it.
     *
     * Every other way a container leaves the copy is the server announcing it — a pushed deletion, a
     * batch that leaves it out — and a container whose going was never announced to this machine had
     * no way out at all. The windows read the copy, so it went on being listed; a write to it was
     * forwarded and answered 404, and the copy carried on regardless. A chat room is where that showed
     * (2026-11-06): its composer bound to a draft the server had already taken away, every keystroke
     * was refused, Back deleted it with a 404, and the next visit bound to it again. That room stayed
     * broken, permanently, while every other room worked.
     *
     * **Not while this machine still owes the server something for it.** A container made here waits in
     * the outbox for its create, and until that goes the server's 404 means "not yet", not "never".
     */
    private forgetGone(containerId: string): void {
        const queue = this.options.outbox?.queue;
        if (queue?.pending().some((item) => item.containerId === containerId)) {
            return;
        }
        if (this.options.forget) {
            this.options.log.info({ containerId }, "the server has no such container; the copy lets go of it");
            this.options.forget(containerId);
        }
    }

    /**
     * A change to a **saved workspace** with no server (ADRs 0008 and 0042).
     *
     * `PATCH /api/view-groups/:id` and nothing else here, because it is the only one of the layout
     * writes whose subject already exists on this machine. Opening a workspace, closing it, renaming
     * it, recolouring it, filing it under a folder: each is a patch of a row the copy is already
     * holding, so the answer is the row with the patch applied and the request goes in the queue.
     *
     * ### Why it is not `server`
     *
     * It was, and the shell had been quietly disagreeing with it since: `state/layout.ts` applies
     * every one of these locally *first* and then sends, because a workspace that waits for a round
     * trip before it opens is a rail that lags the click. So with no server the workspace opened, the
     * window redrew, and a toast said the opposite — "This needs the server" over a thing that had
     * visibly just happened. The classification also disagreed with its own comment in
     * `store/offline.ts`, which has said "and wait" since it was written; `needsServer` does not wait,
     * it refuses.
     *
     * Worse than the toast was what came after it. The patch was lost — nothing wrote it down and
     * nothing held it — so a relaunch still offline read the listing out of the copy and found every
     * workspace exactly as the last pass from the server had left it, with the one that had been
     * closed open again. The copy is updated here for that reason, not for the toast.
     *
     * ### What is deliberately still `server`
     *
     * Creating a saved workspace, deleting one and reordering the rail. A create makes a row that
     * does not exist anywhere yet and a reorder computes a fractional index between two neighbours —
     * both are the server deciding something, rather than a patch of something this machine holds.
     * Nothing is lost by refusing: an *unpinned* workspace never reaches the server at all
     * (`lib/local-view-groups.ts`), so the ordinary "open a new workspace" costs no request offline
     * and never did.
     */
    private async layoutOffline(
        request: IncomingMessage,
        url: URL,
        response: ServerResponse,
        tryServer: boolean
    ): Promise<boolean> {
        const id = /^\/api\/view-groups\/([^/]+)$/.exec(url.pathname)?.[1];
        if (request.method !== "PATCH" || !id) {
            return false;
        }

        const body = await collect(request);
        // Is the server there? Asked by trying, as everywhere else on this path: a reachable server
        // must always be the one that decides, and must never end up with a patch in a queue instead.
        // Not asked with an invented token, as in `deferIfSend`.
        const server = tryServer ? this.options.session.serverUrl() : undefined;
        if (server && (await this.pipedFromServer(request, url, response, { body, server, method: "PATCH" }))) {
            return true;
        }

        /*
         * **Every refusal below is written here rather than left to fall through**, which is the
         * discipline `deferIfSend` already follows for the same reason. The route is `outbox` now, so
         * the sentence `whyUnavailable` writes for it is "This was queued and will be sent when there
         * is one" — true of the answer above and a lie about any of these. A route classified as
         * queueable that answers a 503 claiming it queued something is the same fault as a route
         * classified copyable that no walk fetches: the words say wait, and waiting changes nothing.
         */
        const kept = this.copyToChange(response);
        if (!kept) {
            return true;
        }
        let patch: Record<string, unknown>;
        try {
            patch = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
        } catch {
            return false;
        }

        const held = this.heldViewGroups(kept.store);
        const group = held?.find((candidate) => candidate.id === id);
        if (!held || !group) {
            // The listing was never copied, or it does not name this workspace. Either way this
            // process has nothing to patch and no business inventing a row — and it must not queue
            // one either: a patch of a workspace that may not exist is a 404 saved up for later.
            this.answerJson(
                response,
                503,
                offlineError("There is no server, and this machine has no copy of that workspace.", {
                    copyable: true
                })
            );
            return true;
        }

        this.patchWorkspaceHere(url, response, kept, { id, held, group, patch });
        return true;
    }

    /**
     * The patch applied to the copied listing of saved workspaces and answered with the patched row,
     * and the call queued for the server under the workspace's own id.
     */
    private patchWorkspaceHere(
        url: URL,
        response: ServerResponse,
        kept: { store: LocalStore; outbox: NonNullable<OriginOptions["outbox"]> },
        change: {
            id: string;
            held: Record<string, unknown>[];
            group: Record<string, unknown>;
            patch: Record<string, unknown>;
        }
    ): void {
        const { store, outbox } = kept;
        const { id, held, group, patch } = change;
        applyViewGroupPatch(group, patch);
        store.put("/api/view-groups", {
            status: 200,
            contentType: "application/json",
            body: Buffer.from(JSON.stringify(held))
        });
        outbox.queue.add({
            method: "PATCH",
            path: url.pathname,
            payload: patch,
            label: `Workspace ${group.name}`,
            // Not a container, and the column wants one. The group's own id is the honest value: the
            // queue orders per subject, and two patches of one workspace must go in the order they
            // were made. `Courier` forgets `/api/containers/<id>` after a send, which for this id is
            // a row that does not exist and a delete of nothing.
            containerId: id
        });
        this.options.log.debug({ path: url.pathname }, "patched a saved workspace in the copy and queued it");
        this.answerJson(response, 200, group);
    }

    /**
     * The copy and the queue a change made with no server goes into. Undefined once it has answered
     * the 503 that says this machine keeps no copy to change.
     */
    private copyToChange(
        response: ServerResponse
    ): { store: LocalStore; outbox: NonNullable<OriginOptions["outbox"]> } | undefined {
        const store = this.options.store;
        const outbox = this.options.outbox;
        if (!store || !outbox || this.options.session.policy().mode === "nothing") {
            // This machine keeps nothing (ADR 0041), so there is no listing to patch and no queue to
            // put the patch in. Not copyable: turning the setting on would change it, waiting will not.
            this.answerJson(
                response,
                503,
                offlineError("There is no server, and this machine is not keeping a copy to change.", {
                    copyable: false
                })
            );
            return undefined;
        }
        return { store, outbox };
    }

    /** The copied listing of saved workspaces, as objects to be patched, or undefined. */
    private heldViewGroups(store: LocalStore): Record<string, unknown>[] | undefined {
        let listing: ReturnType<LocalStore["get"]>;
        try {
            listing = store.get("/api/view-groups");
        } catch (error) {
            this.options.log.warn({ err: error }, "the local copy could not be read");
            return undefined;
        }
        if (!listing || listing.status !== 200) {
            return undefined;
        }
        try {
            const parsed: unknown = JSON.parse(listing.body.toString("utf8"));
            return Array.isArray(parsed) ? (parsed as Record<string, unknown>[]) : undefined;
        } catch {
            return undefined;
        }
    }

    /**
     * **"I have looked at this file"**, with or without a server (§7.2, ADRs 0042 and 0103).
     *
     * `PATCH /api/blobs/:id` and nothing else: the safe/unsafe flag, which the file view gates a PDF
     * behind until somebody vouches for it.
     *
     * ### Why it is not `server`
     *
     * It was, and the refusal was the one thing standing between a person and a file this machine
     * already held in full. A PDF copied for offline use opened behind the gate, "Mark safe" was
     * pressed, and the answer was a toast saying "This needs the server" — about a decision that is
     * the person's to make, on bytes that were sitting right here (reported 2026-10-10). The flag is
     * a field of a row this copy holds, so it is the same arrangement as a saved workspace's patch
     * above: the row changed here and answered, the call queued, and the courier delivering it
     * when there is a server. The client announces the change (`blob.safetyChanged`) from the 200
     * exactly as it does online, so every view of the file stops asking at once.
     *
     * ### With a server
     *
     * Forwarded, and the answer read in passing and never stored: replayed, a `PATCH` would be this
     * machine answering a write. But its answer is the blob's row as it now is, and the copy answers
     * `GET /api/blobs/:id` from rows — ahead of the cache — so without this a file marked safe went
     * on reading as unsafe offline until some listing happened to be re-sent. A file still on its way
     * (ADR 0227) is delivered first, because the server cannot flag bytes it has not got.
     *
     * The body is read before forwarding rather than streamed, which is why this is a path of its
     * own and not a branch of the ordinary proxy: a streamed body is gone by the time the proxy finds
     * out there is no server, and the copy would have nothing to apply.
     */
    private async safetyOffline(
        request: IncomingMessage,
        url: URL,
        response: ServerResponse,
        tryServer: boolean
    ): Promise<boolean> {
        if (match(request.method ?? "GET", url.pathname) !== "blobUpdate") {
            return false;
        }
        const body = await collect(request);
        const blobId = /^\/api\/blobs\/([^/]+)$/.exec(url.pathname)?.[1];
        const containerId = url.searchParams.get("containerId");

        // Asked by trying, as everywhere else on this path, and never with an invented token.
        const server = tryServer ? this.options.session.serverUrl() : undefined;
        if (server && (await this.safetyFromServer(request, url, response, { body, server, blobId, containerId }))) {
            return true;
        }

        /*
         * Every refusal below is written here rather than left to fall through, for the reason
         * `layoutOffline` gives: the route is `outbox`, and the sentence `whyUnavailable` has for it
         * says something was queued.
         */
        const kept = this.copyToChange(response);
        if (!kept) {
            return true;
        }
        const { store, outbox } = kept;
        let patch: ReturnType<typeof updateBlobRequestSchema.safeParse>;
        try {
            patch = updateBlobRequestSchema.safeParse(JSON.parse(body.toString("utf8")));
        } catch {
            patch = updateBlobRequestSchema.safeParse(undefined);
        }
        if (
            !blobId ||
            !containerId ||
            !idSchema.safeParse(blobId).success ||
            !idSchema.safeParse(containerId).success ||
            !patch.success
        ) {
            // What the platform would say, now rather than from the queue a day later.
            this.answerJson(response, 400, platformError("bad_request", "That is not a change to a file's flag."));
            return true;
        }

        const row = await this.heldBlobRow(store, blobId, containerId);
        if (!row) {
            // Nothing to change and no business inventing a row — nor queuing a patch of a file this
            // machine has never seen through this container, which is a 404 saved up for later.
            this.answerJson(
                response,
                503,
                offlineError("There is no server, and this machine has no copy of that file.", { copyable: true })
            );
            return true;
        }

        await this.changeSafetyHere(url, response, outbox, { blobId, containerId, row, patch: patch.data });
        return true;
    }

    /**
     * The flag changed through a server that answered, its answer kept in the copy in passing. False
     * when there was no server after all, or something else answered for it.
     */
    private async safetyFromServer(
        request: IncomingMessage,
        url: URL,
        response: ServerResponse,
        ask: { body: Buffer; server: string; blobId: string | undefined; containerId: string | null }
    ): Promise<boolean> {
        const { body, server, blobId, containerId } = ask;
        await this.afterUploadsItNames(request, url, url.pathname);
        try {
            const forwarded = await this.forwardJson(request, url, body, server, "PATCH");
            // Something in between answering for the server is the server not being there, as on
            // the ordinary path (`fromThePlatform`).
            if (await fromThePlatform(forwarded)) {
                const answer = Buffer.from(await forwarded.arrayBuffer());
                if (forwarded.ok && blobId && containerId) {
                    this.keepSafety(url, blobId, containerId, answer);
                }
                response.writeHead(forwarded.status, relayedHeaders(forwarded));
                response.end(answer);
                return true;
            }
            await forwarded.body?.cancel();
            this.failed(url, firstByteMs, new Error(`answered ${forwarded.status} by something else`));
        } catch {
            // Answered below, from what this machine has.
        }
        return false;
    }

    /** The flag changed in the copy's row, answered with that row, and the call queued for the server. */
    private async changeSafetyHere(
        url: URL,
        response: ServerResponse,
        outbox: NonNullable<OriginOptions["outbox"]>,
        change: {
            blobId: string;
            containerId: string;
            row: Record<string, unknown>;
            patch: NonNullable<ReturnType<typeof updateBlobRequestSchema.safeParse>["data"]>;
        }
    ): Promise<void> {
        const { blobId, containerId, row } = change;
        const { safety } = change.patch;
        const updated = { ...row, safety };
        this.keepSafety(url, blobId, containerId, Buffer.from(JSON.stringify(updated)));
        let title: string | undefined;
        try {
            title = (await this.options.model?.get(containerId))?.title || undefined;
        } catch {
            // A label without the file's name is still a label.
        }
        outbox.queue.add({
            method: "PATCH",
            path: url.pathname + url.search,
            payload: change.patch,
            label: `Mark ${title ?? "a file"} ${safety}`,
            // The container the flag was changed through, which is also the one the platform's guard
            // asks about when the courier delivers it.
            containerId
        });
        this.options.log.debug({ path: url.pathname }, "changed a file's flag in the copy and queued it");
        this.answerJson(response, 200, updated);
    }

    /**
     * The blob's row as this machine holds it, through this container: the model's (every listing
     * names it), or the copy's own for a file still on its way (ADR 0227), which no listing has yet.
     */
    private async heldBlobRow(
        store: LocalStore,
        blobId: string,
        containerId: string
    ): Promise<Record<string, unknown> | undefined> {
        try {
            // Settled first, so a flag changed a moment ago here is the one that is changed again.
            await this.options.projection?.flush();
            const fromModel = await this.options.model?.blob(blobId, containerId);
            if (fromModel && typeof fromModel === "object") {
                return fromModel as Record<string, unknown>;
            }
            const held = store.get(rowPath(blobId, containerId));
            if (held?.status === 200) {
                const parsed: unknown = JSON.parse(held.body.toString("utf8"));
                return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
            }
        } catch (error) {
            this.options.log.warn({ err: error, blobId }, "the local copy could not be read");
        }
        return undefined;
    }

    /**
     * A blob's row as it now is, into everything here that answers for it: the projection, which
     * puts it into every listing naming those bytes (the flag is about the bytes, not one of their
     * homes), and the row the copy holds under the blob's own URL, if it holds one.
     */
    private keepSafety(url: URL, blobId: string, containerId: string, row: Buffer): void {
        this.options.projection?.absorb("application/json", row, url.pathname);
        const store = this.options.store;
        if (!store || this.options.session.policy().mode === "nothing") {
            return;
        }
        const path = rowPath(blobId, containerId);
        try {
            if (store.get(path, { touch: false })) {
                store.put(path, { status: 200, contentType: "application/json", body: row });
            }
        } catch (error) {
            this.options.log.warn({ err: error, path }, "could not keep a file's flag");
        }
    }

    /**
     * `offline` says the answer stands in for a server that is not there. An answer this process gives
     * *instead of* asking — a waiting file's row (ADR 0227) — passes `false` unless the server is
     * believed gone, so the window does not conclude it is offline from an answer that was only quick.
     */
    private answerJson(response: ServerResponse, status: number, body: unknown, offline = true): void {
        const marked = offline || this.seemsOffline();
        response.writeHead(status, { "content-type": "application/json", ...(marked && { [offlineHeader]: "1" }) });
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
        optIntoEncoding(headers);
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
            const signal = AbortSignal.timeout(deadline);
            // On the app's socket when it carries the call (ADR 0138) — a structural change and a plugin
            // call both are — and over `fetch` otherwise.
            const answer =
                (await this.options.upstream?.(method, url, headers, body.length > 0 ? body : undefined, signal)) ??
                (await fetch(new URL(url.pathname + url.search, server), {
                    method,
                    headers,
                    // A `Buffer` is a `Uint8Array`, which is what `fetch` will take; the type it is
                    // declared as here is Node's, and the two disagree only on paper.
                    ...(body.length > 0 && { body: new Uint8Array(body) }),
                    redirect: "manual",
                    signal
                }));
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

    /**
     * The `content-disposition` the server would have sent for a blob saved through `url`: an
     * attachment named after the container it was asked through, from this machine's copy of that
     * container.
     *
     * It was a bare `attachment`, on the grounds that the name was not knowledge this side had —
     * which stopped being true when the copy began holding every container (ADR 0103). A browser
     * never noticed, because the shell's link carries a `download` attribute with the name in it; an
     * Android WebView's download listener is handed only the URL and these headers, and saved every
     * file as `content.bin` (reported 2026-10-06). The blob id is the server's own fallback for a
     * container with no title, and is this one's for a container the copy does not hold.
     */
    private async savedAs(url: URL): Promise<Record<string, string>> {
        const blobId = /^\/api\/blobs\/([^/]+)\/content$/.exec(url.pathname)?.[1] ?? "download";
        const containerId = url.searchParams.get("containerId");
        let title: string | undefined;
        try {
            // The model and not the response cache: the shell no longer fetches a container by id,
            // so the cache holds only the ones this machine made (`store/containers.ts`).
            title = containerId ? (await this.options.model?.get(containerId))?.title : undefined;
        } catch (error) {
            this.options.log.warn({ err: error, containerId }, "the local copy could not name a download");
        }
        return { "content-disposition": blobContentDisposition(title, decodeURIComponent(blobId), true) };
    }

    /**
     * The name a download asked for with `&download=1` is saved under, for an answer out of the copy:
     * nothing for any other request.
     *
     * The copy keeps the bytes and the type and not the headers, and the proxy stores what it forwards
     * — so from the second time a file was saved, its download was answered out of the copy (the
     * blob shortcut ahead of the network, a 304, or offline) with no `content-disposition`, and an
     * Android WebView saved it as `content.bin` again (reported 2026-10-07, after `savedAs` had
     * named only the one download nothing had stored).
     */
    private async downloadName(url: URL): Promise<Record<string, string>> {
        return withoutDownload(url) ? this.savedAs(url) : {};
    }

    private answerFromStore(
        path: string,
        response: ServerResponse,
        held: { status: number; contentType: string; body: Buffer; fetchedAt: number },
        extra: Record<string, string> = {},
        ahead: boolean | "whole" = false,
        range?: string
    ): void {
        // A file's bytes, for the part of them a player asked for (`byte-range.ts`). Only a blob, and
        // only one the server answered whole: nothing else this copy keeps is ever asked for in parts.
        const ranged = held.status === 200 && immutableBlobPath(path) ? answerRange(held.body, range) : undefined;
        response.writeHead(ranged?.status ?? held.status, {
            "content-type": held.contentType,
            // Said out loud, so the shell can tell the difference between "the server says this" and
            // "this is what this machine remembers", and show it. Early is not offline (ADR 0002):
            // the server is there and is being asked, so the window must not conclude it has gone.
            // A whole answer says only what this process believes about the server (ADR 0135).
            ...(ahead === "whole"
                ? this.seemsOffline() && { [offlineHeader]: "1" }
                : ahead
                  ? { [fromCopyHeader]: "1" }
                  : { [offlineHeader]: "1" }),
            "x-note-fetched-at": new Date(held.fetchedAt).toISOString(),
            ...blobPolicy(path),
            ...ranged?.headers,
            ...extra
        });
        response.end(ranged?.body ?? held.body);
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
            return this.impatient() ? probeWhenOfflineMs : probeMs;
        }
        if (this.impatient()) {
            return firstByteAfterFailureMs;
        }
        return pluginRpcPath.test(url.pathname) ? pluginRpcMs : firstByteMs;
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
            this.options.log.info("the server answered again; giving it the patient deadline once more");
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
            }
            this.gaveUpAt = now;
        }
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
     *
     * Storing is the difference between this and {@link peek}, and it is a whole method rather than a
     * flag because it spent a release as one. `warm(path, { keep: false })` was wired into the walk as
     * `warm: (path) => attachedTo.warm(path)`, which drops the second argument, typechecks — a
     * narrower function is assignable — and silently kept every answer the caller had asked it not to.
     * An argument that can be forgotten was forgotten; a method that must be supplied cannot be.
     */
    async warm(path: string): Promise<WarmedResponse | undefined> {
        return this.fetchUpstream(path, true);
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
        return this.fetchUpstream(path, false);
    }

    private async fetchUpstream(path: string, keep: boolean): Promise<WarmedResponse | undefined> {
        const store = this.options.store;
        const remote = this.options.session.serverUrl();
        const bearer = this.bearer;
        if (!store || !remote || !bearer || this.options.session.policy().mode === "nothing") {
            return undefined;
        }
        // The backfill's own deadline. It runs on a timer and nobody is watching it, which is exactly
        // why a hung request here is worth refusing: a walk that stops on one socket stops for good.
        // On the first byte and then on silence, never on the whole body — see `walkFirstByteMs`.
        const target = new URL(path, remote);
        const deadline = new AbortController();
        let timer = setTimeout(
            () => deadline.abort(new DOMException("The server did not begin answering in time", "TimeoutError")),
            pluginRpcPath.test(target.pathname) ? pluginRpcMs : walkFirstByteMs
        );
        const quiet = (): void => {
            clearTimeout(timer);
            timer = setTimeout(
                () => deadline.abort(new DOMException("The server stopped sending the answer", "TimeoutError")),
                walkBodyIdleMs
            );
        };
        try {
            return await this.readUpstream(store, path, target, bearer, keep, deadline.signal, quiet);
        } finally {
            clearTimeout(timer);
        }
    }

    /**
     * One read for the walk: revalidated against what the store holds, refused past the 64 MB
     * ceiling before the bytes are in memory, and kept when `keep` says so. `quiet` is called on
     * every sign of life, because the caller's deadline is on silence.
     */
    private async readUpstream(
        store: LocalStore,
        path: string,
        target: URL,
        bearer: string,
        keep: boolean,
        signal: AbortSignal,
        quiet: () => void
    ): Promise<WarmedResponse | undefined> {
        const headers = new Headers({ authorization: `Bearer ${bearer}`, accept: "*/*" });
        optIntoEncoding(headers);
        // The walk re-reads what it holds on every pass; asked as "has this changed?", an unchanged
        // level or text is a 304 of a few hundred bytes. See the same thing in `forward`.
        const held = keep ? store.get(path, { touch: false }) : undefined;
        const revalidate = held?.status === 200 ? held.etag : undefined;
        if (revalidate) {
            headers.set("if-none-match", revalidate);
        }
        /*
         * **On the app's socket when it carries this read** (ADR 0138), and fetched when it does not —
         * a file's bytes, a plugin's code, a setting — or when the socket is somebody else's. The
         * answer comes back as the `Response` a fetch would have given, with the ETag and the
         * `x-ratelimit-*` budget the walk paces itself by, so nothing below knows which it was. Each
         * piece of a large answer is `quiet()`: the deadline is on silence, as it is for a body.
         */
        const upstream =
            (await this.options.upstream?.("GET", target, headers, undefined, signal, quiet)) ??
            (await fetch(target, { headers, redirect: "manual", signal }));
        quiet();
        if (held && revalidate && upstream.status === 304) {
            await upstream.body?.cancel();
            store.revalidated(path);
            this.reached();
            this.options.projection?.absorb(held.contentType, held.body, path);
            return { status: 200, body: held.body };
        }
        this.reached();
        // What the server says is left of this caller's budget, so a walk can spend it rather than
        // guess at it. `@fastify/rate-limit` sends these on every answer, including the 429.
        const rate = rateBudget(upstream.headers);
        if (upstream.status !== 200) {
            return { status: upstream.status, body: Buffer.from(await upstream.arrayBuffer()), ...(rate && { rate }) };
        }

        const body = await this.storableBody(upstream, path, quiet);
        if (body === undefined) {
            return { status: 200, body: Buffer.alloc(0), ...(rate && { rate }) };
        }
        const contentType = upstream.headers.get("content-type") ?? "application/octet-stream";
        if (keep) {
            store
                .putAsync(path, { status: 200, contentType, body, etag: upstream.headers.get("etag") ?? undefined })
                .catch((error: unknown) => {
                    this.options.log.warn({ err: error, path }, "could not keep a response");
                });
            this.options.projection?.absorb(contentType, body, path);
        }
        return { status: 200, body, ...(rate && { rate }) };
    }

    /**
     * A 200's body, read whole while `quiet` hears each piece. Undefined, logged, once it is past what
     * the copy can store (`storableBytes`).
     */
    private async storableBody(upstream: Response, path: string, quiet: () => void): Promise<Buffer | undefined> {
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
            return undefined;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        // The same cast the streaming path above uses: a `ReadableStream` is async-iterable in Node
        // and has been for years, and the DOM lib this project compiles against does not say so.
        const incoming = (upstream.body ?? []) as unknown as AsyncIterable<Uint8Array>;
        for await (const chunk of incoming) {
            quiet();
            total += chunk.length;
            if (total > storableBytes) {
                this.options.log.debug({ path }, "too big for the local copy; left on the server");
                return undefined;
            }
            chunks.push(Buffer.from(chunk));
        }
        return Buffer.concat(chunks);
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

    /** When {@link keepTheCopyLevel} last asked. */
    private levelCheckedAt = 0;

    /**
     * **The copy answered; make sure it is being kept level** (ADR 0135).
     *
     * A whole answer is only as fresh as the push, and the push flows only while the sync socket is up.
     * That socket reconnects on a backoff of up to thirty seconds — and what used to cut the backoff
     * short was every read the window made reaching the server and coming back
     * ({@link reached} → `serverAnswered`). The copy answers those reads now, so after a blip the socket
     * waited out its backoff while the window read a copy nothing was bringing up to date.
     *
     * So an answer given while the socket is down sends one probe behind it, at most every few seconds:
     * a server that answers is proof it is there, the socket dials at once, and its catch-up brings the
     * copy level and tells the window what moved. A probe that fails says nothing — the socket's own
     * backoff and the shell's probe are what decide the app is offline.
     */
    private keepTheCopyLevel(): void {
        const gateway = this.options.gateway;
        const server = this.options.session.serverUrl();
        const now = Date.now();
        if (!gateway || gateway.online !== false || !server || now - this.levelCheckedAt < levelCheckEveryMs) {
            return;
        }
        this.levelCheckedAt = now;
        void fetch(new URL(probePath, server), { signal: AbortSignal.timeout(probeMs) })
            .then(async (answer) => {
                const platform = answer.ok && (await fromThePlatform(answer));
                await answer.body?.cancel().catch(() => undefined);
                if (platform) {
                    this.reached();
                }
            })
            .catch(() => undefined);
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
    private carriesThisSession(request: IncomingMessage): boolean {
        const header = request.headers.authorization;
        if (typeof header !== "string" || !header.startsWith("Bearer ")) {
            return false;
        }
        const token = header.slice("Bearer ".length);
        // Invented here while there was no server (ADR 0002), for this very session.
        if (isOfflineToken(token)) {
            return true;
        }
        const owner = this.options.session.user()?.id;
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
            upstream = secure
                ? await connectVerified({ host: target.hostname, port, servername: target.hostname })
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

        // A secure socket has already connected — the TLS handshake and its certificate check
        // (tls/verify.ts) finish before it is handed over — so there is no event left to wait for.
        // Only a plain socket still has one.
        if (!secure) {
            await new Promise<void>((resolve) => upstream.once("connect", resolve));
        }

        upstream.write(upgradeHead(request, target));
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
 *
 * The platform's own rule, not a copy of it. This used to be `-[0-9a-f]{8,}\.` — hex — and Vite's
 * hashes are base64url (`index-of8ghswA.js`), so 1182 of the 1193 first-party plugin files went to the
 * server on every load of an installed app that held every one of them.
 */
function immutableAsset(url: URL): boolean {
    return /^\/api\/plugins\/[^/]+\/assets\//.test(url.pathname) && isContentHashed(url.pathname);
}

/**
 * A blob's bytes, which are the same bytes for ever (ADR 0005, ADR 0002).
 *
 * The id names a sha256 and the platform deduplicates by it, so "the content of blob X" is a question
 * with one answer for the life of the instance. What can change is whether this reader may still have
 * it — which is exactly the staleness the copy already accepts everywhere else, on a machine that is
 * holding the bytes on its own disk either way.
 *
 * The blob's **row** is not this: `safety` is a decision a person makes later (§3.4), so it is a read
 * like any other and is asked of the server while there is one.
 */
function immutableBlob(url: URL): boolean {
    return /^\/api\/blobs\/[^/]+\/content$/.test(url.pathname);
}

/** {@link immutableBlob}, for a path and query as the copy keys them. */
function immutableBlobPath(path: string): boolean {
    return /^\/api\/blobs\/[^/]+\/content$/.test(path.split("?", 1)[0]!);
}

/** The `Range` a request asked for, if it asked for one part of a file. */
function rangeOf(request: IncomingMessage): string | undefined {
    const header = request.headers.range;
    return typeof header === "string" && header ? header : undefined;
}

/** The bearer a request carries, or nothing. */
function bearerOf(request: IncomingMessage): string | undefined {
    const header = request.headers.authorization;
    return typeof header === "string" && header.startsWith("Bearer ") ? header.slice("Bearer ".length) : undefined;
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

/**
 * `/api/blobs/:id/content?…&download=1` as the plain content URL, or `undefined` for anything else.
 *
 * Only that one route and only that one parameter: this exists to undo a difference the client puts
 * in on purpose, not to make the copy answer approximately.
 */
function withoutDownload(url: URL): string | undefined {
    if (!url.searchParams.has("download") || match("GET", url.pathname) !== "blobContent") {
        return undefined;
    }
    const plain = new URL(url);
    plain.searchParams.delete("download");
    return `${plain.pathname}${plain.search}`;
}

/**
 * The upstream headers the window is given: none that are hop-by-hop or describe an encoding `fetch`
 * already undid, and never `set-cookie`.
 */
function relayedHeaders(upstream: Response): Record<string, string | string[]> {
    const out: Record<string, string | string[]> = {};
    const decoded = upstream.headers.has("content-encoding");
    upstream.headers.forEach((value, name) => {
        /*
         * **The length, when it is still the length of what is sent** — a body `fetch` did not
         * decode. It is hop-by-hop in general, because a decoded body is longer than the length
         * the server gave; but a file that was not compressed arrives byte for byte, and without
         * its length the Android app's download of a file the copy does not hold could only say
         * "busy", never how far it was (`DownloadService.kt`), and could not tell a file the
         * server stopped sending half way from a whole one.
         */
        if (name === "content-length" && !decoded) {
            out[name] = value;
            return;
        }
        if (hopByHop.has(name) || decodedAway.has(name)) {
            return;
        }
        if (name === "set-cookie") {
            // Taken, not passed on. See the class comment: the session lives in this process.
            return;
        }
        out[name] = value;
    });
    return out;
}

/**
 * Streams a body to the window and collects it as it goes, up to {@link storableBytes}. The whole
 * body once the last chunk has been written, or undefined when it was too large to keep.
 */
async function streamCollecting(
    body: AsyncIterable<Uint8Array>,
    response: ServerResponse
): Promise<Buffer | undefined> {
    const chunks: Buffer[] = [];
    let total = 0;
    let storable = true;
    for await (const chunk of body) {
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
        return undefined;
    }
    return Buffer.concat(chunks);
}

/** The `x-ratelimit-*` budget an answer carries, or undefined unless all three are numbers. */
function rateBudget(headers: Headers): { limit: number; remaining: number; resetSeconds: number } | undefined {
    const budget = {
        limit: Number(headers.get("x-ratelimit-limit")),
        remaining: Number(headers.get("x-ratelimit-remaining")),
        resetSeconds: Number(headers.get("x-ratelimit-reset"))
    };
    return Object.values(budget).every((value) => Number.isFinite(value)) ? budget : undefined;
}

/** The 503 every `/api/*` request gets before the user has said which server to use. */
function answerNotConfigured(response: ServerResponse): void {
    response.writeHead(503, { "content-type": "application/json" });
    response.end(
        JSON.stringify({
            error: { code: "not_configured", message: "No server is configured yet." },
            code: "not_configured",
            message: "No server is configured yet."
        })
    );
}

/**
 * The platform's error shape — **actually the platform's, at last**.
 *
 * This wrote `{ code, message }` for its whole life, one level up from where the shell reads it.
 * `lib/api.ts` takes `error?.error?.message` and falls back to `Request failed with ${status}`, so
 * every sentence this file writes was discarded at the last hop and every offline failure in the
 * product — a PDF, a listing, a search, a send — arrived as the same five words and a number. The
 * three reasons `store/offline.ts` exists to tell apart were flattened back into one string by the
 * envelope, after all the work of keeping them separate.
 *
 * `copyable` stays a top-level field of its own rather than going into `details`, which the platform
 * has already spoken for: it is `Record<string, string>` keyed by JSON path, for saying which field
 * of a request failed validation. A boolean about the copy is not that.
 *
 * The flat fields are written **beside** the envelope rather than replaced by it. Nothing in the
 * shell ever read them, but this main process is installed and the shell is fetched, so the two are
 * versioned apart (CLAUDE.md, "Releasing") — a body that satisfies both readings cannot be the thing
 * that breaks a shell this build has never met.
 */
/** The platform's error envelope for a refusal that is not about being offline. See {@link offlineError}. */
function platformError(code: string, message: string): Record<string, unknown> {
    return { error: { code, message }, code, message };
}

function offlineError(message: string, details?: { copyable: boolean }): Record<string, unknown> {
    return {
        error: { code: "offline", message },
        code: "offline",
        message,
        ...details
    };
}

/**
 * `ViewGroupService.update`'s answer, computed here, over the row the copy is holding.
 *
 * It mirrors the server field for field on purpose, trimming and all, so that the group the shell is
 * handed offline is the group it would have been handed online — and so that the same row is what a
 * relaunch reads back out of the copy before the queue has drained. Fields the patch does not
 * mention are left exactly as they were, which is what a PATCH means.
 *
 * `active` is the one that is not a field. It is an instruction — "stamp this as the one I am
 * looking at" — and `lastActiveAt` is what it writes, which is how `mostRecent` in `state/layout.ts`
 * picks the workspace to restore. Mutates in place: the caller is writing the whole listing back.
 */
function applyViewGroupPatch(group: Record<string, unknown>, patch: Record<string, unknown>): void {
    const now = new Date().toISOString();
    if (typeof patch.name === "string") {
        group.name = patch.name.trim();
    }
    if ("color" in patch) {
        group.color = patch.color;
    }
    if ("icon" in patch) {
        group.icon = patch.icon;
    }
    if (typeof patch.pinned === "boolean") {
        group.pinned = patch.pinned;
    }
    if (typeof patch.open === "boolean") {
        group.open = patch.open;
    }
    if ("folder" in patch) {
        // Empty is not a folder name, as the server has it: a rename that clears the box files the
        // group under nothing rather than under "".
        group.folder = typeof patch.folder === "string" && patch.folder.trim() ? patch.folder.trim() : null;
    }
    if (patch.layout !== undefined) {
        group.layout = patch.layout;
    }
    if (patch.active) {
        group.lastActiveAt = now;
    }
    group.updatedAt = now;
}

/**
 * What a read the copy holds goes up with: the stored answer, and its entity tag as the only
 * `if-none-match` (the window's own is dropped wherever there is a store). Rewrites `headers`.
 */
function revalidating(
    request: IncomingMessage,
    path: string,
    store: LocalStore | undefined,
    headers: Headers
): { heldBefore: ReturnType<LocalStore["get"]>; revalidate: string | undefined } {
    // The answer itself and not only its tag, read before asking: a 304 then always has something to
    // answer with, whatever the store evicts or fails to open while the question is out.
    const heldBefore = store && request.method === "GET" ? store.get(path, { touch: false }) : undefined;
    const revalidate = heldBefore?.status === 200 ? heldBefore.etag : undefined;
    if (store) {
        headers.delete("if-none-match");
        if (revalidate) {
            headers.set("if-none-match", revalidate);
        }
    }
    return { heldBefore, revalidate };
}

/** The upgrade request as it is replayed to `target`: its own headers, less the host and the cookie. */
function upgradeHead(request: IncomingMessage, target: URL): string {
    const lines = [`GET ${target.pathname}${target.search} HTTP/1.1`, `Host: ${target.host}`];
    for (const [name, value] of Object.entries(request.headers)) {
        if (value === undefined || name === "host" || name === "cookie") {
            continue;
        }
        lines.push(`${name}: ${Array.isArray(value) ? value.join(", ") : value}`);
    }
    return `${lines.join("\r\n")}\r\n\r\n`;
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
    response.writeHead(upstream.status, relayedHeaders(upstream));
    response.end(Buffer.from(await upstream.arrayBuffer()));
}

/** A fetched response's headers as the window may see them: no hop-by-hop, decoded-away or cookie header. */
function relayedHeaders(upstream: Response): Record<string, string> {
    const out: Record<string, string> = {};
    upstream.headers.forEach((value, name) => {
        if (!hopByHop.has(name) && !decodedAway.has(name) && name !== "set-cookie") {
            out[name] = value;
        }
    });
    return out;
}

/**
 * Headers that describe a body `fetch` has already undone.
 *
 * `fetch` decodes a compressed answer as it reads it, so what reaches the window is the plain bytes
 * and a `Content-Encoding` beside them would be a lie the window's network stack acts on — it tries to
 * inflate JSON and fails the request. Every build up to 1.0.21 forwarded it, which is why the server
 * compresses nothing for those (`packages/server/src/http/transport.ts`).
 */
const decodedAway = new Set(["content-encoding"]);

/**
 * Asks the server for its compressed, validated answers: this proxy decodes before the window sees
 * anything ({@link decodedAway}), and says so, because the server cannot tell it from 1.0.21 by the
 * window's user agent. The encodings are the ones `fetch` can undo, not the ones the window offered.
 */
function optIntoEncoding(headers: Headers): void {
    headers.set("accept-encoding", "br, gzip, deflate");
    headers.set(acceptsEncodingHeader, "1");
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

/** `Server-Timing` with one more metric on it, keeping whatever the server already put there. */
export function withTiming(existing: string | string[] | undefined, name: string, ms: number): string {
    const metric = `${name};dur=${ms.toFixed(1)}`;
    const before = Array.isArray(existing) ? existing.join(", ") : existing;
    return before ? `${before}, ${metric}` : metric;
}
