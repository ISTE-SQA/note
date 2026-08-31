import { createServer, request as httpRequest, type Server } from "node:http";
import type { Socket } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createLogger } from "../packages/desktop/src/logger.js";
import { LocalOrigin, type RunningOrigin } from "../packages/desktop/src/origin.js";
import { Session } from "../packages/desktop/src/session.js";
import { ShellSource } from "../packages/desktop/src/shell-source.js";
import { OfflineContainers } from "../packages/desktop/src/store/containers.js";
import { loadKey } from "../packages/desktop/src/store/crypto.js";
import { Outbox } from "../packages/desktop/src/store/outbox.js";
import { LocalStore } from "../packages/desktop/src/store/store.js";
import { Courier } from "../packages/desktop/src/sync/courier.js";
import { LocalDocuments } from "../packages/desktop/src/sync/documents.js";

/**
 * The desktop app's offline half, driven by a real browser against the real shell.
 *
 * ### Why this exists, and why it is not `e2e-desktop`
 *
 * Everything under ADR 0041–0046 — the local copy, the outbox, offline search, making a container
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
        contract: 2,
        platform: "linux",
        configure: async () => ({ ok: true }),
        offline: async () => ({ ok: true, available: true, policy: { mode: "recent" }, usage: { rows: 0, bytes: 0 } }),
        outbox: async () => ({ ok: true, items: [] }),
        onOutboxChanged: () => () => {},
        survival: async () => ({ ok: true }),
        vpn: async () => ({ ok: true }),
        onVpnChanged: () => () => {},
        info: async () => ({ contract: 2, version: window.__noteAppVersion ?? "9.9.9" }),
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
    courier: Courier;
    /**
     * The bearer the courier drains the outbox with.
     *
     * In the real application this is the sync gateway's hello token; there is no gateway here, so
     * the spec hands over one it signed in with. A courier with no token waits, which is the same
     * thing it does with no network.
     */
    setToken: (token: string) => void;
    /** Stops forwarding, so the origin can reach nothing. */
    goOffline: () => Promise<void>;
    /** Starts forwarding again on the same port, so the session and the copy are untouched. */
    goOnline: () => Promise<void>;
    stop: () => Promise<void>;
}

/** A proxy that forwards to the dev server until it is asked not to. Closing it *is* going offline. */
async function startProxy(port: number): Promise<Server> {
    const target = new URL(serverUrl);
    /**
     * Every socket this proxy has accepted, so that going offline can destroy them.
     *
     * `closeAllConnections()` does not reach an **upgraded** one: a WebSocket is detached from the
     * HTTP server the moment it stops being a request, so the server no longer counts it and an
     * awaited `close()` waits for a socket nothing will ever end. That reads as the UI hanging.
     */
    const live = new Set<Socket>();
    const proxy = createServer((incoming, outgoing) => {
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
    });

    /**
     * The sync socket, which a `request` handler alone does not carry.
     *
     * Without this the shell can reach the API and never opens its WebSocket, so the window sits in
     * "connecting" for ever — and every test in this file would have been running against a
     * half-offline app while believing it was online. It is also what makes the *indicator* testable
     * at all: the whole question it answers is whether this socket is up.
     */
    proxy.on("upgrade", (incoming, socket, head) => {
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
            if (upstreamHead?.length) {
                socket.unshift(upstreamHead);
            }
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

    await new Promise<void>((resolve, reject) => {
        proxy.once("error", reject);
        proxy.listen(port, "127.0.0.1", resolve);
    });
    return proxy;
}

/** Which sockets belong to which proxy, so {@link shut} can destroy exactly those. */
const sockets = new WeakMap<Server, Set<Socket>>();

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

export async function startHarness(): Promise<Harness> {
    const dir = mkdtempSync(join(tmpdir(), "note-offline-e2e-"));
    const log = createLogger({ level: "error", console: false });

    const port = await freePort();
    let proxy: Server | undefined = await startProxy(port);

    const session = new Session(join(dir, "session.json"), box, log);
    session.setServerUrl(`http://127.0.0.1:${port}`);

    const sealer = loadKey(box, session.storeKey(), (value) => session.rememberStoreKey(value))!;
    const store = new LocalStore(join(dir, "store.sqlite"), sealer, log);
    const documents = new LocalDocuments(store, log);
    const outbox = new Outbox(join(dir, "outbox.sqlite"), sealer, log);
    const containers = new OfflineContainers(store, documents, outbox, log);
    let token: string | undefined;
    const courier = new Courier({ session, outbox, log, token: () => token, store });

    // `bundled` is the installer's copy of the shell, and in a checkout that is the build `npm run
    // dev` is already serving. Nothing is fetched from the server for it, so the window is the real
    // application whether or not there is a network — which is the point of ADR 0039.
    const shell = new ShellSource({ bundled: clientDist, cacheRoot: join(dir, "shell-cache"), session, log });

    const local = new LocalOrigin({ session, shell, log, store, containers });
    const running = await local.start();

    return {
        running,
        store,
        outbox,
        containers,
        courier,
        setToken: (value: string) => {
            token = value;
        },
        goOffline: async () => {
            if (proxy) {
                await shut(proxy);
                proxy = undefined;
            }
        },
        goOnline: async () => {
            proxy ??= await startProxy(port);
        },
        stop: async () => {
            if (proxy) {
                await shut(proxy);
            }
            courier.stop();
            await local.stop();
            outbox.close();
            store.close();
            rmSync(dir, { recursive: true, force: true });
        }
    };
}
