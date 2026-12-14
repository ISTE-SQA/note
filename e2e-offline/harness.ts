/*
 * **This file is typechecked by `e2e-offline/tsconfig.check.json`, which `npm run typecheck` runs.**
 *
 * Playwright transpiles a spec without checking it, so for as long as nothing else looked at this
 * directory, a harness that had drifted from `main.ts` failed fourteen minutes into a suite instead
 * of two seconds into a compile — which is how `this.options.peek is not a function` was found. Not
 * named `tsconfig.json`, so that Playwright's own resolution is left exactly as it was.
 */
import {
    createServer,
    request as httpRequest,
    type IncomingMessage,
    type Server,
    type ServerResponse
} from "node:http";
import type { Socket } from "node:net";
import { routes, url, type Container } from "@note/protocol";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createLogger, type Level } from "../packages/desktop/src/logger.js";
import { LocalOrigin, launchHeader, type RunningOrigin } from "../packages/desktop/src/origin.js";
import { Session } from "../packages/desktop/src/session.js";
import { ShellSource } from "../packages/desktop/src/shell-source.js";
import { AccessSweep, ownCheckedKey } from "../packages/desktop/src/store/access-sweep.js";
import { Backfill } from "../packages/desktop/src/store/backfill.js";
import { OfflineContainers } from "../packages/desktop/src/store/containers.js";
import { LocalDatabase } from "../packages/desktop/src/store/database.js";
import { forgetContainer, forgetUntracedSources } from "../packages/desktop/src/store/forget.js";
import { ContainerModel } from "../packages/desktop/src/store/model.js";
import { Projection } from "../packages/desktop/src/store/projection.js";
import { LocalSearch } from "../packages/desktop/src/store/search.js";
import { PluginAssets } from "../packages/desktop/src/store/plugin-assets.js";
import { loadKey } from "../packages/desktop/src/store/crypto.js";
import { Outbox } from "../packages/desktop/src/store/outbox.js";
import { PermissionRefresh } from "../packages/desktop/src/store/permission-refresh.js";
import { batchWithPendingEdits } from "../packages/desktop/src/store/pending-edits.js";
import { LocalStore } from "../packages/desktop/src/store/store.js";
import { pushedPosition, pushSince, rememberPush } from "../packages/desktop/src/store/watermarks.js";
import { Courier } from "../packages/desktop/src/sync/courier.js";
import { LocalUploads } from "../packages/desktop/src/store/uploads.js";
import { LocalDocuments } from "../packages/desktop/src/sync/documents.js";
import { SyncGateway } from "../packages/desktop/src/sync/gateway.js";
import { socketCaller } from "../packages/desktop/src/sync/upstream-calls.js";

/**
 * The desktop app's offline half, driven by a real browser against the real shell.
 *
 * ### Why this exists, and why it is not `e2e-desktop`
 *
 * Everything under ADRs 0041, 0042 and 0045 — the local copy, the outbox, offline search, making a container
 * with no server — hangs off a `LocalStore`, and a `LocalStore` needs a key from the OS keyring. On a
 * headless Linux box `safeStorage.isEncryptionAvailable()` is false, so the real application
 * constructs `LocalOrigin` with **none of it** and behaves like a browser tab with a proxy. The
 * desktop suite therefore cannot reach any of this, and says so in as many words where it checks the
 * offline setting.
 *
 * The unit suites go the other way and inject a fake key, but they drive the origin with `fetch`. That
 * is the gap this closes, and it is the gap a shipped bug walked through: `packages/desktop/test/`
 * asked for `/children` with no query, the copy answered, and every test was green — while the actual
 * shell asks for `/children?limit=200` and every plugin view asks for `?limit=500`, none of which the
 * copy had a row for. A directory made offline came up saying it could not load its contents, and
 * nothing in the repo was in a position to notice, because nothing ran the *client* against the copy.
 *
 * So: the real `LocalOrigin`, with a real `LocalStore` under a fake `SecretBox`, serving the real
 * built shell out of `packages/client/dist`, driven by Chromium. Everything except Electron.
 *
 * ### Being offline
 *
 * The origin is pointed at a **throwaway proxy**, not at the dev server. Closing the proxy is "the
 * server is unreachable" for this test and this test only — the stack on 8080 keeps running, and the
 * session the origin is holding stays exactly as it was, which is the state the feature is about.
 */

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

/** The dev stack's API. The suite needs one running; it makes no attempt to start one. */
export const serverUrl = process.env.SERVER_URL ?? `http://127.0.0.1:${process.env.PORT ?? "8080"}`;
export const clientDist = join(repoRoot, "packages/client/dist");

export const adminEmail = process.env.SEED_ADMIN_EMAIL ?? "admin@note.local";
export const adminPassword = process.env.SEED_ADMIN_PASSWORD ?? "admin";

/**
 * A plaintext stand-in for Electron's `safeStorage`, which is the one thing this box cannot provide.
 *
 * Nothing else about the store is faked: the same sealing, the same SQLite, the same eviction. What
 * is replaced is where the key comes from.
 */
const box = {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(`enc:${plain}`, "utf8"),
    decryptString: (encrypted: Buffer) => encrypted.toString("utf8").replace(/^enc:/, "")
};

/**
 * The preload's `window.note`, which this harness has to provide itself.
 *
 * There is no preload here — that is Electron's — and without the bridge the shell believes it is a
 * browser tab: no window controls, no offline section, and, the one that matters for what this suite
 * is about, it goes on registering a service worker the desktop app has no use for. Testing the
 * desktop app with the bridge missing is testing a different product.
 *
 * Every function answers the shape the real one answers and does nothing, because nothing here drives
 * the main process. `desktop` and `contract` are the two a shell actually feature-detects on. Keep
 * `contract` in step with `packages/desktop/preload.cjs`.
 */
export const bridgeScript = `
    window.note = {
        desktop: true,
        contract: 4,
        platform: "linux",
        configure: async () => ({ ok: true }),
        offline: async () => ({
            ok: true,
            available: true,
            policy: { mode: "recent" },
            usage: { rows: 0, bytes: 0 },
            // Every field the real answer carries. Since 1.0.0 the shell reads them rather than
            // guarding each one (ADR 0130), so a stub that answers half of it is a stub of an app
            // that could not exist.
            account: null,
            others: 0,
            backfill: null,
            plugins: null,
            restore: null,
            // Where the window's code came from, which the real app answers on every poll. A stub
            // that left it out would put the panel into its "this app is too old to say" branch,
            // which is a statement about an app this harness is not pretending to be.
            shell: {
                source: "cache",
                trusted: true,
                build: "harness-build",
                cached: { files: 0, bytes: 0 },
                served: { cache: 0, server: 0, bundled: 0 }
            }
        }),
        outbox: async () => ({ ok: true, items: [] }),
        onOutboxChanged: () => () => {},
        survival: async () => ({ ok: true }),
        info: async () => ({ contract: 4, version: window.__noteAppVersion ?? "9.9.9" }),
        // The operating system's notifications (ADR 0053). There is no main process here to draw
        // one, and "this machine cannot" is the answer the shell is built to accept — it logs a line
        // and leaves the row in the centre, which is what this suite is about.
        notify: async () => ({ shown: false, reason: "unsupported" }),
        onNotificationActivated: () => () => {},
        // Wired to the real gateway through a function the spec exposes, because the shell's whole
        // question here is what the *app* says about its own socket. Polled rather than pushed: there
        // is no IPC in this harness, and what is under test is the shell's use of the answer.
        server: async () => (window.__gatewayOnline ? await window.__gatewayOnline() : null),
        onServerChanged: (listener) => {
            let last = undefined;
            const timer = setInterval(async () => {
                if (!window.__gatewayOnline) {
                    return;
                }
                const now = await window.__gatewayOnline();
                if (now !== last) {
                    last = now;
                    listener(now);
                }
            }, 250);
            return () => clearInterval(timer);
        },
        update: async () => ({ state: "unsupported", reason: "not in this harness" }),
        onUpdateChanged: () => () => {},
        setTheme: () => {},
        controlsRect: () => {}
    };
`;

export interface Harness {
    running: RunningOrigin;
    store: LocalStore;
    outbox: Outbox;
    containers: OfflineContainers;
    /**
     * Drops one container from the copy, exactly as the socket's `containerChanged deleted` and the
     * walk's end-of-pass sweep do (ADR 0103, `store/forget.ts`).
     *
     * Both of those are wired or wirable, and neither is dependable *here*: a spec deletes its
     * fixture in a `finally`, a moment after asking for the network back, and the gateway's socket
     * has usually not finished reconnecting — measured, six of a run's twenty-three fixtures were
     * still in the copy at the end. This suite is testing offline reads, not removal propagation, so
     * its cleanup says so directly rather than racing a frame.
     */
    forget: (containerId: string) => void;
    courier: Courier;
    /** The peer that terminates the window's socket and holds the one to the server (ADR 0042). */
    gateway: SyncGateway;
    /** The plugins' code in the copy (ADR 0102), started by the gateway when the registry moves. */
    pluginCopy: PluginAssets;
    /**
     * Runs the "Everything" walk (ADR 0041) to completion against the real server, and answers what it
     * copied.
     *
     * The real walk, the real routes, the real store — because the thing worth proving is not that
     * `Backfill` calls `documents.apply`, which a unit test with a fake server said all along while
     * the platform was refusing every one of those requests. It is that a container copied this way
     * and then opened with no server has its content in it.
     *
     * **Bounded by handing it its own starting point.** The dev instance is ~800 containers behind a
     * 600-request window, so an unscoped pass would spend minutes waiting out rate limits and starve
     * whatever else is using the stack. `from` is answered to the walk **as the server's answer** for
     * `/api/containers/roots`, for the length of the pass, so it starts there. Everything below the
     * root is fetched from the server for real, by the real walk.
     *
     * This used to seed the copy instead and rely on the walk reading its own held listing. That is
     * no longer a thing the walk does — a listing is how it learns what exists, and one it read out
     * of the copy is yesterday's answer to that question, which is what left a page made in the
     * browser uncopied and blank offline until the copy aged out a day later.
     */
    copyEverything: (
        from: Record<string, unknown>[],
        options?: PassScope
    ) => Promise<{ containers: number; documents: number }>;
    /**
     * **Every enabled plugin's code, copied before the first spec runs** (ADR 0102).
     *
     * A machine that is about to be offline has run this long before, on its own timer. A harness
     * that left it to the first spec made that spec pay a whole first copy — twelve hundred files,
     * fifteen seconds on a quiet machine and seventy on a busy one — inside its own budget, and fail
     * on a timeout that had nothing to do with what it tests.
     *
     * The pass needs a credential, which in the product is the last bearer a window used. This signs
     * in over the API and hands the origin one the same way: by asking it something with it.
     */
    copyPlugins: () => Promise<void>;
    /** A pass that keeps its watermark and reads the change feed. See the implementation. */
    catchUp: (
        from: Record<string, unknown>[],
        options?: PassScope
    ) => Promise<{ containers: number; documents: number }>;
    /**
     * The access sweep, wired as `core/background.ts` wires it (ADR 0103): run on every welcome, at
     * the end of a walk pass with no socket, and on any answer from the server once the socket has
     * been down for the grace (`AccessSweep.answered`, through the origin's `serverReached`).
     */
    accessSweep: AccessSweep;
    /**
     * Every request the proxy forwarded to the API, oldest first — the last {@link forwardedKept} of
     * them. A request the origin answered out of the copy is not here, which is what makes this the
     * place to prove that something never reached the server. Upgrades are not counted.
     */
    forwarded: () => readonly { method: string; url: string }[];
    /** Whether the copy holds this container's row in full (`ContainerModel.permissions`). */
    holds: (containerId: string) => Promise<boolean>;
    /**
     * The bearer the courier drains the outbox with.
     *
     * In the real application this is the sync gateway's hello token; the gateway here is the real
     * one, but the courier is wired to a token the spec signed in with rather than to the socket, so
     * that draining the outbox does not depend on the socket being up. A courier with no token waits,
     * which is the same thing it does with no network.
     */
    setToken: (token: string) => void;
    /**
     * Stops forwarding, so the origin can reach nothing.
     *
     * Copies the plugins' code first, which is what a real machine has done by the time it is offline
     * — see the implementation for why leaving it out made this whole suite a race.
     */
    goOffline: () => Promise<void>;
    /**
     * **Something answers, and it is not the server.** A forwarded port whose far end has gone
     * replies 401 rather than failing, so every test the app makes for reachability passes.
     */
    goRude: () => void;
    /** Undoes {@link Harness.goRude} without touching the session or the copy. */
    goPolite: () => void;
    /**
     * **New connections go nowhere and the established socket keeps working** — a firewall dropping
     * new SYNs. The gateway's socket to the server stays healthy, so nothing about the connection
     * looks wrong, while every request hangs.
     */
    goStalled: () => void;
    /** Undoes {@link Harness.goStalled}. */
    goUnstalled: () => void;
    /**
     * **Requests are forwarded and upgrades are refused** — a tunnel that carries the web and not the
     * socket. The state a real log showed for two and a half minutes, and the one a person calls
     * pseudo-online: everything the window can see is working, and nothing live is.
     */
    refuseSockets: (value?: boolean) => void;
    /**
     * **The network vanishing without saying so**, which is the case a heartbeat exists for and the
     * one {@link goOffline} does not cover: destroying a socket fires `close` and the shell reconnects
     * on the spot. A cable pulled, a tunnel dropped, a laptop carried out of range does none of that
     * — the socket stays `OPEN` at both ends and simply stops carrying anything, for as long as TCP
     * takes to give up, which is minutes.
     *
     * Reading is stopped on the upstream half of every upgraded connection, so nothing the server
     * says reaches the window and the window is never told why.
     */
    goSilent: () => void;
    /** Starts forwarding again on the same port, so the session and the copy are untouched. */
    goOnline: () => Promise<void>;
    stop: () => Promise<void>;
}

/**
 * What a pass may see of what other people shared, beyond the pretend roots.
 *
 * The walk's share list is the server's real answer, asked through the proxy, **narrowed to these
 * ids** — the shares a spec made for itself. Everything else shared with the signed-in account is
 * somebody else's fixture (see `scoped` in {@link startHarness}). The first copy's rows are narrowed
 * the same way: what is reachable from the roots or from one of these.
 */
interface PassScope {
    shared?: readonly string[];
}

/** How the access sweep is timed. The product's own values unless a spec file says otherwise. */
export interface HarnessOptions {
    /** `AccessSweepOptions.graceMs`: how long the socket has to have been down. 60 s in the app. */
    sweepGraceMs?: number;
    /** `AccessSweepOptions.intervalMs`: the least time between two sweeps. 5 min in the app. */
    sweepIntervalMs?: number;
}

/** How many forwarded requests {@link Harness.forwarded} keeps: enough for any spec, bounded for a run. */
const forwardedKept = 20_000;

/** A proxy that forwards to the dev server until it is asked not to. Closing it *is* going offline. */
async function startProxy(port: number, seen: { method: string; url: string }[]): Promise<Server> {
    const target = new URL(serverUrl);
    /**
     * Every socket this proxy has accepted, so that going offline can destroy them.
     *
     * `closeAllConnections()` does not reach an **upgraded** one: a WebSocket is detached from the
     * HTTP server the moment it stops being a request, so the server no longer counts it and an
     * awaited `close()` waits for a socket nothing will ever end. That reads as the UI hanging.
     */
    const live = new Set<Socket>();
    /** The upstream halves of upgraded connections, which {@link Harness.goSilent} stops reading. */
    const paused = new Set<Socket>();
    /**
     * Whether this proxy has become a black hole.
     *
     * Pausing the sockets that already exist is not enough on its own: the shell closes a socket it
     * believes is dead and immediately opens another, and a proxy that still answers *new*
     * connections would hand it a healthy one and the window would be right back online. A network
     * that has gone swallows new attempts too, which is what this flag is.
     */
    let silent = false;
    /**
     * Whether this proxy answers *instead of* the server — a dead tunnel, a captive portal, a reverse
     * proxy whose upstream is gone.
     *
     * The case {@link Harness.goOffline} and {@link Harness.goSilent} both miss, and the one a real
     * report arrived about. Neither of those produces an **answer**: one refuses the connection and
     * the other swallows it, and the desktop app treats both correctly because its `fetch` throws.
     * A machine reached through a forwarded port does something else entirely when the far end goes
     * — it replies, with a 401 of its own — and an app whose whole test for "is the server there" is
     * whether a request came back then believes it is online, forwards the 401 to the window, and
     * serves nothing from the copy it is holding.
     */
    let rude = false;
    /**
     * **New connections go nowhere; the socket that is already up keeps working.**
     *
     * A firewall that drops new SYNs, or a tunnel that has stopped accepting while its established
     * connections still flow. The shape a report arrived in, and the one that makes the connection
     * indicator *right* and the product broken at the same time: the sync socket is genuinely alive,
     * so it says online, while every request written into a pooled socket whose peer is gone simply
     * waits. Unlike {@link Harness.goSilent} the upgraded sockets are left alone, which is the whole
     * difference.
     */
    let stalling = false;
    /**
     * **The web works and the socket does not.**
     *
     * A tunnel or reverse proxy that forwards requests and refuses upgrades, which is a shape that
     * turned up in a log from a real machine: two and a half minutes of `1006` on the socket while
     * every request came back perfectly. It is the state a person calls pseudo-online — the window
     * has everything it can see working, and sync, presence and the agent are dead.
     */
    let socketless = false;
    const proxy = createServer((incoming, outgoing) => {
        answer(incoming, outgoing);
    });

    function answer(incoming: IncomingMessage, outgoing: ServerResponse): void {
        if (silent || stalling) {
            return;
        }
        if (rude) {
            // What a dev-tunnel endpoint says when it cannot reach the machine behind it. Note's own
            // 401 is JSON in the platform's error shape; this is deliberately not.
            outgoing.writeHead(401, { "content-type": "text/html" });
            outgoing.end("<html><body>401 Unauthorized</body></html>");
            return;
        }
        seen.push({ method: incoming.method ?? "GET", url: incoming.url ?? "" });
        if (seen.length > forwardedKept) {
            seen.splice(0, seen.length - forwardedKept);
        }
        const forwarded = httpRequest(
            {
                hostname: target.hostname,
                port: target.port,
                path: incoming.url,
                method: incoming.method,
                headers: { ...incoming.headers, host: target.host }
            },
            (answer) => {
                outgoing.writeHead(answer.statusCode ?? 502, answer.headers);
                answer.pipe(outgoing);
            }
        );
        forwarded.on("error", () => {
            if (!outgoing.headersSent) {
                outgoing.writeHead(502);
            }
            outgoing.end();
        });
        incoming.pipe(forwarded);
    }

    /**
     * The sync socket, which a `request` handler alone does not carry.
     *
     * Without this the shell can reach the API and never opens its WebSocket, so the window sits in
     * "connecting" for ever — and every test in this file would have been running against a
     * half-offline app while believing it was online. It is also what makes the *indicator* testable
     * at all: the whole question it answers is whether this socket is up.
     */
    proxy.on("upgrade", (incoming, socket, head) => {
        if (socketless) {
            socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
            return;
        }
        if (rude) {
            socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
            return;
        }
        if (silent) {
            return;
        }
        const upstream = httpRequest({
            hostname: target.hostname,
            port: target.port,
            path: incoming.url,
            method: incoming.method,
            headers: { ...incoming.headers, host: target.host }
        });
        upstream.on("upgrade", (answer, upstreamSocket, upstreamHead) => {
            const lines = Object.entries(answer.headers).flatMap(([name, value]) =>
                (Array.isArray(value) ? value : [value]).map((one) => `${name}: ${String(one)}`)
            );
            socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines.join("\r\n")}\r\n\r\n`);
            /*
             * **Written on to the client, not pushed back into what the client is sending.**
             *
             * `upstreamHead` is whatever the *server* sent in the same TCP segment as its `101` — its
             * first WebSocket frames, and they belong downstream, in front of everything the pipe
             * below will carry. This was `socket.unshift(upstreamHead)`, which puts them on the
             * **client's** read buffer instead — which that same pipe sends *to the server*. So the
             * server was handed its own frames back, unmasked; RFC 6455 says a server receiving an
             * unmasked frame must close the connection, and it did: `1006`, with nothing in any log
             * anywhere to say why.
             *
             * Invisible almost always, because the `101` and the first frame usually arrive in
             * separate segments and the head is empty. It stops being empty exactly when the server
             * has something ready to send the instant it upgrades — which is what happens when a
             * client asks for a ten-thousand-row copy — so the harness broke the connection at the
             * one moment this suite most needed it, and did it in nine of twenty-four specs.
             */
            if (upstreamHead?.length) {
                socket.write(upstreamHead);
            }
            paused.add(upstreamSocket);
            upstreamSocket.on("close", () => paused.delete(upstreamSocket));
            upstreamSocket.pipe(socket).pipe(upstreamSocket);
            upstreamSocket.on("error", () => socket.destroy());
            socket.on("error", () => upstreamSocket.destroy());
        });
        upstream.on("error", () => socket.destroy());
        if (head?.length) {
            upstream.write(head);
        }
        upstream.end();
    });

    proxy.on("connection", (socket) => {
        live.add(socket);
        socket.on("close", () => live.delete(socket));
    });
    sockets.set(proxy, live);
    upstreamSockets.set(proxy, paused);
    silence.set(proxy, {
        stop: () => {
            silent = true;
            for (const socket of paused) {
                socket.pause();
            }
        },
        start: () => {
            silent = false;
            rude = false;
            stalling = false;
            socketless = false;
            for (const socket of paused) {
                socket.resume();
            }
        },
        stall: () => {
            stalling = true;
        },
        refuseSockets: (value: boolean) => {
            socketless = value;
            if (value) {
                // The one that is already up has to go, or nothing changes for a window that is
                // already connected — which is the only interesting case.
                for (const socket of paused) {
                    socket.destroy();
                }
            }
        },
        unstall: () => {
            stalling = false;
        },
        beRude: () => {
            rude = true;
            // The live connections go too, or the socket that is already open keeps working and the
            // window has no reason to ask this proxy anything.
            for (const socket of live) {
                socket.destroy();
            }
        },
        bePolite: () => {
            rude = false;
        }
    });

    await new Promise<void>((resolve, reject) => {
        proxy.once("error", reject);
        proxy.listen(port, "127.0.0.1", resolve);
    });
    return proxy;
}

/** Which sockets belong to which proxy, so {@link shut} can destroy exactly those. */
const sockets = new WeakMap<Server, Set<Socket>>();
/** The upstream half of each upgraded connection, for the silent-network case. */
const upstreamSockets = new WeakMap<Server, Set<Socket>>();
/** How to turn each proxy into a black hole, and back. See {@link Harness.goSilent}. */
const silence = new WeakMap<
    Server,
    {
        stop: () => void;
        start: () => void;
        beRude: () => void;
        bePolite: () => void;
        stall: () => void;
        unstall: () => void;
        refuseSockets: (value: boolean) => void;
    }
>();

/**
 * Closing it **and dropping what is already connected**.
 *
 * `close()` alone stops it accepting and then waits for the open sockets, and the shell always has
 * one open: the sync socket, which is a WebSocket and by design does not end. So an awaited plain
 * `close()` never resolves, the test hangs at whatever it does next, and the failure reads as the UI
 * being stuck rather than as the harness never having gone offline.
 *
 * Dropping the live connections is also the more honest simulation. A network that goes away does not
 * wait for the socket to say it is finished.
 */
async function shut(server: Server): Promise<void> {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    for (const socket of sockets.get(server) ?? []) {
        socket.destroy();
    }
    await closed;
}

async function freePort(): Promise<number> {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const address = probe.address();
    const port = typeof address === "object" && address ? address.port : 0;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    return port;
}

/**
 * What `core.ts` reads, from the same place: the plugin registry as the local copy last saw it — the
 * runtime view, which every account can read, and not the administrative `/api/plugins` this read
 * until it was noticed that it had drifted: nothing in the harness was deferrable, so a message sent
 * with no server failed here where the app would have queued it.
 */
function deferrableActions(store: LocalStore, pluginId: string): string[] {
    const cached = store.get("/api/plugins/runtime");
    if (!cached) {
        return [];
    }
    try {
        const plugins = JSON.parse(cached.body.toString("utf8")) as { id: string; deferrable?: string[] }[];
        return plugins.find((plugin) => plugin.id === pluginId)?.deferrable ?? [];
    } catch {
        return [];
    }
}

export async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
    const dir = mkdtempSync(join(tmpdir(), "note-offline-e2e-"));
    // Quiet by default; `OFFLINE_LOG=debug` turns the origin's own account of every request on,
    // which is the only way to see whether a window that is doing nothing is still asking anything.
    const level = (process.env.OFFLINE_LOG as Level | undefined) ?? "error";
    const log = createLogger({ level, console: level !== "error" });

    const port = await freePort();
    /** What the proxy forwarded, across every proxy this harness starts. See {@link Harness.forwarded}. */
    const seen: { method: string; url: string }[] = [];
    let proxy: Server | undefined = await startProxy(port, seen);

    const session = new Session(join(dir, "session.json"), box, log);
    session.setServerUrl(`http://127.0.0.1:${port}`);

    const sealer = loadKey(box, session.storeKey(), (value) => session.rememberStoreKey(value))!;
    const store = new LocalStore(join(dir, "store.sqlite"), sealer, log);
    const documents = new LocalDocuments(store, log);
    const outbox = new Outbox(join(dir, "outbox.sqlite"), sealer, log);

    /*
     * **The local database, which this suite did not have and the app has never been without.**
     *
     * `main.ts` builds these four together, inside the block that builds the copy at all, and a
     * `LocalOrigin` with a store and no database is a wiring the product does not ship. It went
     * unnoticed while the database only fed offline search — which this suite does not exercise —
     * and stopped being invisible the moment container reads moved onto rows (ADR 0041): a listing
     * asked for with a `limit` the copy was not written under is a miss, and the workaround that
     * used to hide that (stripping `limit` from the cache key) went with the change.
     *
     * The lesson is the one this suite exists for. Every conclusion it draws is only about the app
     * to the extent that it is *built* like the app.
     */
    const database = new LocalDatabase(dir, sealer, log);
    await database.open();
    const projection = new Projection(database, store, documents, log);
    // What was changed with no server stays changed until it is delivered, as `core.ts` has it.
    projection.layOver(() => outbox.pendingEdits());
    documents.onChanged((containerId) => projection.touched(containerId));
    let token: string | undefined;
    // Files taken here and delivered from here (ADR 0227), wired as `core.ts` wires them.
    const uploads = new LocalUploads(store, outbox, log);
    store.keepWhile(() => uploads.keptPaths());
    // The app's socket for container operations, wired as `core.ts` wires it (ADR 0138). Read lazily:
    // the gateway is made below.
    const upstream = socketCaller(() => gateway);
    const courier = new Courier({
        session,
        outbox,
        log,
        upstream,
        token: () => token,
        store,
        delivered: (item, answer) => {
            if (item.method === "PUT") {
                uploads.delivered(item.path, answer);
            }
        }
    });
    uploads.connect(() => courier.drain());

    // `bundled` is the installer's copy of the shell, and in a checkout that is the build `npm run
    // dev` is already serving. Nothing is fetched from the server for it, so the window is the real
    // application whether or not there is a network — which is the point of ADR 0002.
    const shell = new ShellSource({ bundled: clientDist, cacheRoot: join(dir, "shell-cache"), session, log });

    /*
     * **The socket the window opens ends here, not at the server** (ADR 0042), and leaving this out
     * made the suite a different product from the app.
     *
     * With no gateway the origin forwards `/api/ws` byte for byte, so the window's socket dies when
     * the network does and the shell's own reconnection is what comes back. The real app terminates
     * it in this process: the window's socket stays open through anything, and the socket that can
     * actually die is the one *this* holds to the server. Every conclusion the suite drew about
     * reconnecting was therefore about a socket the desktop app does not have — including a fix that
     * measured beautifully here and did nothing at all on the reporter's machine.
     */
    /**
     * The real model, with one answer this suite has to be able to scope.
     *
     * `pretendRoots` is how every spec here keeps a pass inside its fixture: the walk asks the server
     * what the roots are, and this stands in front of that. Since ADR 0135 the *shell* asks the model
     * rather than the response cache, and the model holds the signed-in account's real roots the
     * moment anybody signs in — so without this the tree offline draws the instance's Home, whose
     * children were never copied, instead of the fixture that was.
     *
     * Only `roots` is overridden, and only while a pass is scoping itself. Everything else — the
     * levels, the batches, the text — is the real model answering out of the real rows, which is the
     * whole point of the suite.
     */
    const realModel = new ContainerModel(database);
    const scopedModel = Object.create(realModel) as ContainerModel;
    scopedModel.roots = async (ownerId) => (copiedRoots as Container[] | undefined) ?? realModel.roots(ownerId);

    const containers = new OfflineContainers(store, documents, outbox, log, projection, realModel);

    /** `core/state.ts`'s `forgetContainer`: the row, its bodies and files, and its document in the peer. */
    const forgetOne = (containerId: string): void => forgetContainer(containerId, store, projection, documents);

    /**
     * The access sweep (ADR 0103), made below once the walk it reconciles shares through exists. Read
     * lazily, as `core.ts` reads `copy.accessSweep`: the gateway and the origin are made before it.
     */
    const swept: { sweep?: AccessSweep } = {};
    const sweepFailed = (error: unknown): void => {
        log.warn({ err: error }, "could not check what this account may still read");
    };

    /**
     * What a share change moved, re-read; and what a sweep asks about, verified (ADR 0103). Wired as
     * `core/copy.ts`'s `newPermissionRefresh`, through the origin's `peek` — so through the proxy.
     */
    const permissionRefresh = new PermissionRefresh({
        held: (ids) => realModel.permissions(ids),
        descendants: (containerId) => projection.descendants(containerId),
        fetch: (path) => local.peek(path),
        apply: (rows) => projection.apply(rows),
        forget: forgetOne,
        forgotten: (ids) => gateway.relayUnreadable(ids),
        log
    });

    /** Filled in once the plugin copy below exists; the gateway calls it when the registry moves. */
    const pluginCopyTrigger: { run?: () => void } = {};

    const gateway = new SyncGateway({
        session,
        documents,
        log,
        /*
         * **Told when the plugins move, the way `main.ts` is** (ADR 0102). A plugin the platform
         * adopted while this app is connected reaches the copy through this and nothing else: the
         * socket announces a new registry version, the gateway writes it down, and the write starts a
         * pass. Without it the harness would only ever copy plugins on the way offline, and could not
         * show that a rebuild reaches a running app on its own.
         */
        registryVersion: {
            read: () => {
                const written = Number(store.meta("plugin-registry-version"));
                return Number.isInteger(written) && written >= 0 ? written : undefined;
            },
            write: (version) => {
                store.setMeta("plugin-registry-version", String(version));
                pluginCopyTrigger.run?.();
            }
        },
        /*
         * **The live half of ADR 0103, which this harness did not have and `main.ts` has never been
         * without.** A container deleted while the app is running leaves the copy when the frame
         * says so; the walk's sweep is the other half, for what went while nobody was listening, and
         * this suite runs neither on a timer.
         *
         * Without it the copy kept every container it had ever seen deleted, which for this file
         * means every earlier spec's fixture root — all of them children of the busiest level in the
         * instance. The tree is a virtual list (`SidebarRows`, `OVERSCAN`), so it mounts the first
         * `viewport / row + 12` rows and no more: at twenty-nine children of Home it drew
         * twenty-eight, and the one it left out was the newest, which is the one every spec here is
         * looking for. It surfaced now because reads stopped going to the server — a listing used to
         * be answered by the instance, which of course knew the earlier fixtures were gone.
         */
        onContainerGone: forgetOne,
        // The launch reads, kept level the way `core.ts` keeps them (ADR 0135). Called only once the
        // socket is welcomed, which is after `local` below exists.
        launchReads: { refresh: (read): Promise<boolean> => local.refreshLaunchRead(read) },
        /*
         * **The container read path, wired the way `main.ts` wires it** (ADR 0103, 0135).
         *
         * Left out, and it made this suite a different product twice over. The push is what fills
         * the copy with rows now — the shell no longer fetches a level, so nothing else does — so
         * without `apply` the copy held only what a walk had gone and got, and a fixture expanded
         * while online was in no offline listing at all.
         */
        // And what was queued goes the moment the server is back, as in `core.ts`.
        // And a welcome is when the sweep runs (`core/copy-socket.ts`).
        onChange: (online) => {
            if (online) {
                void courier.drain();
                void swept.sweep?.connected().catch(sweepFailed);
            }
        },
        containers: {
            since: () => pushSince(store),
            asHeld: (rows) => batchWithPendingEdits(rows, outbox.pendingEdits()),
            apply: async (batch) => {
                const live = batch.rows.filter((row) => !row.deletedAt);
                // A level that moved is a subtree to read again, asked before the write as
                // `core/copy-socket.ts`'s `applyPushed` asks it.
                const moved = await permissionRefresh.changed(live).catch(() => [] as string[]);
                await projection.apply(live);
                if (moved.length > 0) {
                    void permissionRefresh.refresh(moved).catch(sweepFailed);
                }
                for (const row of batch.rows) {
                    if (row.deletedAt) {
                        forgetOne(row.id);
                    }
                }
                for (const id of batch.removed) {
                    forgetOne(id);
                }
                // What a move or a withdrawn share took out of what this account reads.
                if (batch.unreadable && batch.unreadable.length > 0) {
                    void permissionRefresh.withdraw(batch.unreadable).catch(sweepFailed);
                }
                /*
                 * **A live frame says nothing about where the copy stands**, exactly as `core.ts` has it
                 * (ADR 0103). Taking its `complete: true` at face value marked every level listed on
                 * the strength of one pushed row — which cost nothing while the copy answered only
                 * offline, and since ADR 0135, when it answers whole levels connected too, made it
                 * answer for levels it had never been sent.
                 */
                const position = pushedPosition(batch);
                if (!position) {
                    return;
                }
                rememberPush(store, position.watermark);
                if (position.complete) {
                    // The whole copy, as `main.ts` does it — see `Projection.markEveryLevelListed`.
                    await projection.markEveryLevelListed();
                }
            }
        }
    });

    const local = new LocalOrigin({
        session,
        shell,
        log,
        upstream,
        store,
        containers,
        gateway,
        projection,
        model: scopedModel,
        search: new LocalSearch(database),
        uploads,
        // Every answer from the server itself, which with no socket is what starts the sweep (`core.ts`).
        serverReached: () => {
            void swept.sweep?.answered().catch(sweepFailed);
        },
        // The same wiring as `main.ts`, down to where the answer comes from: which actions may wait is
        // the plugin's own declaration, read out of the registry the copy is holding. Without this the
        // origin has no outbox, `deferIfSend` returns at its first line, and every plugin call in the
        // suite quietly took a path the app never takes.
        outbox: {
            queue: outbox,
            deferrable: (pluginId: string, action: string) => deferrableActions(store, pluginId).includes(action)
        }
    });
    const running = await local.start();

    /**
     * What this suite pretends the instance's roots are, while a walk is running.
     *
     * The walk asks the server for `/api/containers/roots` on every pass — it has to, or it cannot
     * see anything made since the last one — so the copy can no longer be seeded to scope it. This
     * is the honest replacement: the *server* says these are the roots, for the length of one pass,
     * which is what keeps the walk inside the fixture instead of copying the whole dev instance.
     */
    let pretendRoots: unknown[] | undefined;
    /**
     * The same roots, for as long as the copy they scoped exists.
     *
     * {@link pretendRoots} is cleared the moment a pass ends, because it stands in for the *server's*
     * answer and the walk is the only thing that asks. This one is what the **shell** sees, and it has
     * to outlive the pass exactly as the row `local.keep` writes below does — the specs read the tree
     * long after the copy was made. Two variables rather than one lifetime for both: a pass that
     * pretended for the whole spec would have the walk scoping itself on the next tick as well.
     */
    let copiedRoots: unknown[] | undefined;
    /** The shares the running pass may see, for as long as {@link pretendRoots} is set. See {@link PassScope}. */
    let passShared: readonly string[] = [];

    /**
     * The two answers this suite substitutes for the server's, whichever door the walk comes through.
     *
     * `warm` keeps what it fetches and `peek` does not, and the walk uses both — so the scoping below
     * has to sit in front of the pair rather than inside one of them. It was inside `warm` alone
     * while `peek` was a `{ keep: false }` option on it, which is how this harness came to be a third
     * copy of `main.ts`'s wiring with its own way of being wrong.
     */
    const scoped = async (path: string): Promise<{ status: number; body: Buffer } | undefined> => {
        if (pretendRoots && path === "/api/containers/roots") {
            const body = Buffer.from(JSON.stringify(pretendRoots));
            local.keep(path, "application/json", body);
            return { status: 200, body };
        }
        /*
         * And the second frontier the walk has since ADR 0112: what other people have shared.
         *
         * **The server's real answer, through the proxy, narrowed to the shares the spec made**
         * ({@link PassScope}). It used to be an empty answer made up here, which kept a pass from
         * copying whatever happens to be shared with the account this suite signs in as — somebody
         * else's fixtures, on a development instance — and also meant no pass ever recorded a share,
         * so the walk's share reconcile, the sweep that forgets a withdrawn one and the relay that
         * tells the windows (`sharesMoved`) had nothing to work on. A failed answer is passed on as
         * one: the walk then records no shares, as it would against a server that refused.
         */
        if (pretendRoots && path === url("containerShares")) {
            const answer = await local.peek(path);
            if (answer?.status !== 200) {
                return { status: answer?.status ?? 503, body: answer?.body ?? Buffer.alloc(0) };
            }
            const real = JSON.parse(answer.body.toString("utf8")) as {
                byMe?: unknown[];
                withMe?: { id: string }[];
                users?: unknown[];
            };
            const allowed = new Set(passShared);
            const idOf = (item: unknown): unknown =>
                typeof item === "object" && item !== null ? (item as { id?: unknown }).id : item;
            const body = Buffer.from(
                JSON.stringify({
                    ...real,
                    byMe: (real.byMe ?? []).filter((item) => allowed.has(idOf(item) as string)),
                    withMe: (real.withMe ?? []).filter((item) => allowed.has(item.id))
                })
            );
            local.keep(path, "application/json", body);
            return { status: 200, body };
        }
        return undefined;
    };

    /**
     * And the third frontier, which is the whole of one since ADR 0103.
     *
     * A first copy no longer descends from the roots — it asks `/api/containers/all` for everything
     * this account can read — so pretending the roots no longer scopes it, and a spec that used to
     * copy two containers copied the signed-in account's nine and a half thousand and timed out.
     *
     * Scoped by doing what the route does and then narrowing it: page the real answer, then keep only
     * the rows reachable from the pretend roots by `parentId`. That is exactly the set the route
     * would return for an account holding nothing but this fixture, so the suite exercises the path
     * the app actually takes rather than the fallback — which is the mistake this harness has now
     * made twice.
     */
    const scopedFirstCopy = async (path: string): Promise<{ status: number; body: Buffer } | undefined> => {
        if (!pretendRoots || !path.startsWith(`${routes.containerFirstCopy.pattern}?`)) {
            return undefined;
        }
        const rows: { id: string; parentId: string | null }[] = [];
        let after: string | undefined;
        let now = 0;
        for (let page = 0; page < 200; page += 1) {
            const answer = await local.peek(
                url("containerFirstCopy", { ...(after !== undefined && { after }), limit: 500 })
            );
            if (answer?.status !== 200) {
                return undefined;
            }
            const parsed = JSON.parse(answer.body.toString("utf8")) as {
                rows: { id: string; parentId: string | null }[];
                nextCursor: string | null;
                now: number;
            };
            now = page === 0 ? parsed.now : now;
            rows.push(...parsed.rows);
            if (parsed.nextCursor === null) {
                break;
            }
            after = parsed.nextCursor;
        }

        // Reachability from the pretend roots. Repeated until nothing new is added rather than in one
        // pass, because the rows arrive in id order and a child can precede its parent.
        // And from the shares the spec made, which `/all` returns as rows of their own (ADR 0112).
        const keep = new Set([...(pretendRoots as { id: string }[]).map((root) => root.id), ...passShared]);
        for (let round = 0; round < 64; round += 1) {
            const before = keep.size;
            for (const row of rows) {
                if (row.parentId !== null && keep.has(row.parentId)) {
                    keep.add(row.id);
                }
            }
            if (keep.size === before) {
                break;
            }
        }
        return {
            status: 200,
            body: Buffer.from(JSON.stringify({ rows: rows.filter((row) => keep.has(row.id)), nextCursor: null, now }))
        };
    };

    // The walk behind "Everything" (ADR 0041), wired exactly as `main.ts` wires it.
    const backfill = new Backfill({
        warm: async (path) => (await scoped(path)) ?? (await scopedFirstCopy(path)) ?? (await local.warm(path)),
        peek: async (path) => (await scoped(path)) ?? (await scopedFirstCopy(path)) ?? (await local.peek(path)),
        held: (path) => local.held(path),
        keep: (path, contentType, body) => local.keep(path, contentType, body),
        // As `main.ts` wires it: a first copy that holds the whole readable set says so, and without
        // this every folder in a fresh copy refuses its listing offline (ADR 0135, 0103).
        levelsKnown: (containerIds) => projection.markManyListed(containerIds),
        // The rest as `core/background.ts`'s `newBackfill` has it: what the feed's removals and a
        // withdrawn share drop, the subtree a withdrawn share takes with it, what a gained share lets
        // go of, and what the windows hear of a page or a share no frame carried.
        forget: forgetOne,
        descendants: (containerId) => projection.descendants(containerId),
        accessGained: () => {
            forgetUntracedSources(store);
        },
        copied: (page) => void gateway.relayWalked(page),
        sharesMoved: (forgotten) => void gateway.relaySharesMoved(forgotten),
        onProgress: (progress) => {
            if (progress.state === "done") {
                void swept.sweep?.walked().catch(sweepFailed);
            }
        },
        store,
        documents,
        log,
        burstPerSecond: 200
    });

    /**
     * The access sweep, as `core/background.ts`'s `newAccessSweep` makes it. The account is the one
     * the session says is signed in, which is the account `core/copy.ts` opens the copy for.
     */
    const sweep = new AccessSweep({
        wanted: () => session.policy().mode !== "nothing",
        online: () => gateway.online,
        shares: () => backfill.reconcileSharesNow(),
        held: async () => {
            const user = session.user();
            return user ? realModel.notOwnedBy(user.id) : [];
        },
        verify: (ids) => permissionRefresh.verify(ids),
        owned: async () => {
            const user = session.user();
            return user ? realModel.ownedBy(user.id) : [];
        },
        owed: () =>
            new Set(
                outbox
                    .all()
                    .filter((item) => !(item.state === "failed" && item.method === "DELETE"))
                    .map((item) => item.containerId)
            ),
        ownCheckedAt: {
            read: () => {
                const at = Number(store.meta(ownCheckedKey));
                return Number.isFinite(at) && at > 0 ? at : undefined;
            },
            write: (at) => store.setMeta(ownCheckedKey, String(at))
        },
        log,
        ...(options.sweepGraceMs !== undefined && { graceMs: options.sweepGraceMs }),
        ...(options.sweepIntervalMs !== undefined && { intervalMs: options.sweepIntervalMs })
    });
    swept.sweep = sweep;

    /*
     * The plugins' own code (ADR 0102), which `main.ts` runs on every setting that keeps anything and
     * this harness runs on the way offline — see {@link Harness.goOffline}.
     *
     * Leaving it out makes the copy a different product in the way that matters most here: a document
     * whose bytes are in the peer still opens **blank** if the code that draws documents is not on the
     * machine, and the failure looks identical from the outside. The first run of the test below spent
     * a pass proving the words were missing when what was missing was `dev.note.document`.
     */
    const plugins = new PluginAssets({
        warm: (path) => local.warm(path),
        holds: (path) => local.holds(path),
        stored: (prefix) => store.pathsUnder(prefix),
        forget: (path) => store.forget(path),
        version: () => gateway.registryVersion,
        // Every file, every pass: this harness is a checkout, and a suite that trusted a fingerprint
        // it wrote a moment ago would not be exercising the copy at all (ADR 0102).
        verify: () => true,
        watermark: {
            read: () => store.meta("plugin-assets"),
            write: (value) => store.setMeta("plugin-assets", value)
        },
        log
    });
    pluginCopyTrigger.run = () => void plugins.run();

    return {
        running,
        store,
        outbox,
        containers,
        courier,
        pluginCopy: plugins,
        setToken: (value: string) => {
            token = value;
        },
        goSilent: () => {
            if (proxy) {
                silence.get(proxy)?.stop();
            }
        },
        goRude: () => {
            if (proxy) {
                silence.get(proxy)?.beRude();
            }
        },
        goStalled: () => {
            if (proxy) {
                silence.get(proxy)?.stall();
            }
        },
        refuseSockets: (value = true) => {
            if (proxy) {
                silence.get(proxy)?.refuseSockets(value);
            }
        },
        goUnstalled: () => {
            if (proxy) {
                silence.get(proxy)?.unstall();
            }
        },
        goPolite: () => {
            if (proxy) {
                silence.get(proxy)?.bePolite();
            }
        },
        goOffline: async () => {
            /*
             * **A plugin copy pass first, because the real application has always had one.**
             *
             * `main.ts` runs `PluginAssets` on its own timer for every setting that keeps anything
             * (ADR 0102): the machine holds every enabled plugin's code long before anybody goes
             * anywhere, independently of which bundles a window happened to import. This harness
             * built one and never ran it, so the only plugin code in the copy was whatever the shell
             * had finished fetching — and the shell imports all fifteen bundles at startup, taking
             * about two seconds over it.
             *
             * That left every spec here racing: a test that signed in, expanded a level and cut the
             * network was pulling the plug in the middle of the shell's own startup, and the copy
             * held four bundles out of fifteen. It passed for as long as it did because the shell was
             * always a little ahead — until reads started being answered locally, which made
             * expanding a level fast enough to arrive before the plugins did. The specs that broke
             * were the two that assert on the console.
             *
             * So this is the fidelity fix rather than a wait: a machine that is about to be offline
             * has copied the plugins, and asserting on a console that is racing startup is not a test
             * of anything. Cheap after the first pass — the fingerprints have not moved (ADR 0102).
             */
            await plugins.run();
            if (proxy) {
                await shut(proxy);
                proxy = undefined;
            }
        },
        goOnline: async () => {
            /*
             * **The pretend roots end with the offline part of the spec that made them.** They stand in
             * for the roots so the tree offline draws the copied fixture, and they used to outlive it:
             * connected, the server's answer followed behind and replaced them. Since ADR 0135 the copy's
             * answer is the answer, so a spec that came after one that copied drew *that* spec's
             * fixture as its whole top level.
             */
            copiedRoots = undefined;
            /*
             * Both ways of being unreachable are undone here, and the second one is easy to forget:
             * a proxy that was *silenced* is still listening, so `??=` alone leaves the black hole in
             * place and every test after it runs against a network that is never coming back. It cost
             * two unrelated-looking failures further down the file.
             */
            if (proxy) {
                silence.get(proxy)?.start();
                return;
            }
            proxy = await startProxy(port, seen);
        },
        gateway,
        forget: forgetOne,
        accessSweep: sweep,
        forwarded: () => seen,
        holds: async (containerId: string) => (await realModel.permissions([containerId])).has(containerId),
        copyPlugins: async () => {
            const login = await fetch(`${serverUrl}/api/auth/login`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ email: adminEmail, password: adminPassword })
            });
            const { accessToken } = (await login.json()) as { accessToken: string };
            await fetch(`http://127.0.0.1:${running.port}/api/plugins/runtime`, {
                headers: { [launchHeader]: running.secret, authorization: `Bearer ${accessToken}` }
            });
            await plugins.run();
            const progress = plugins.progress();
            if (progress.state !== "complete") {
                throw new Error(`the plugin copy did not finish: ${JSON.stringify(progress)}`);
            }
        },
        copyEverything: async (from, scope) => {
            /*
             * **A first copy, every time**, which is what this method has always meant.
             *
             * Since ADR 0103 a pass holding a watermark reads the change feed and never walks — so
             * without this, the *second* spec in a file inherits the first one's watermark, reads a
             * feed scoped to nothing in particular, and reports zero containers for a fixture it was
             * asked to copy. The store outlives a spec; the copy this method describes does not.
             *
             * `catchUp` below is the other half: the pass that deliberately keeps its watermark, which
             * is what a real second launch does.
             */
            store.setMeta("backfill.watermark", "0");
            store.setMeta("backfill.walk", "0");
            store.setMeta("backfill.shares", "");
            pretendRoots = from;
            copiedRoots = from;
            passShared = scope?.shared ?? [];
            // Seeded as well as answered. The walk reads the server for this now, so the seed is not
            // what scopes the pass any more — but the *shell* has already cached the instance's real
            // roots by signing in, and leaving that row in place would have the sidebar draw the
            // whole instance offline instead of the fixture.
            local.keep("/api/containers/roots", "application/json", Buffer.from(JSON.stringify(from)));
            try {
                backfill.start();
                await plugins.run();
                for (let i = 0; i < 600; i += 1) {
                    if (backfill.progress().state !== "running") {
                        break;
                    }
                    await new Promise((resolve) => setTimeout(resolve, 50));
                }
                const progress = backfill.progress();
                if (progress.state !== "done") {
                    throw new Error(`the copy did not finish: ${JSON.stringify(progress)}`);
                }
                return { containers: progress.containers, documents: progress.documents };
            } finally {
                pretendRoots = undefined;
                passShared = [];
            }
        },
        /**
         * A pass that keeps where it stands: the change feed, which is what every launch after the
         * first one does (ADR 0103).
         *
         * Scoped the same way — a share list of nothing — but the feed itself is instance-wide and
         * ACL-filtered, so its counts are about the instance and not about the fixture. What a spec
         * can assert after this is what ended up in the copy, not how much of it there was.
         */
        catchUp: async (from, scope) => {
            pretendRoots = from;
            copiedRoots = from;
            passShared = scope?.shared ?? [];
            try {
                backfill.start();
                for (let i = 0; i < 600; i += 1) {
                    if (backfill.progress().state !== "running") {
                        break;
                    }
                    await new Promise((resolve) => setTimeout(resolve, 50));
                }
                const progress = backfill.progress();
                if (progress.state !== "done") {
                    throw new Error(`the copy did not catch up: ${JSON.stringify(progress)}`);
                }
                return { containers: progress.containers, documents: progress.documents };
            } finally {
                pretendRoots = undefined;
                passShared = [];
            }
        },
        stop: async () => {
            backfill.stop();
            if (proxy) {
                await shut(proxy);
            }
            gateway.close();
            courier.stop();
            await local.stop();
            outbox.close();
            await database.close();
            store.close();
            rmSync(dir, { recursive: true, force: true });
        }
    };
}
