import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { url as routeUrl, type User } from "@note/protocol";
import { Agent, setGlobalDispatcher } from "undici";
import {
    backgroundPass,
    configure,
    core,
    networkAllowed,
    nudge,
    offline,
    outboxCommand,
    refreshShellBehindTheWindow,
    setAway,
    setMetered,
    startCore,
    stopCore
} from "../core.js";
import { createLogger } from "../logger.js";
import type { SecretBox } from "../session.js";
import { nativeContract } from "../shell-source.js";
import { verifiedConnector } from "../tls/verify.js";
import { HeadlessWindow } from "./headless.js";
import { finishShare, listShares, receiveShare, serveShare } from "./share.js";

/**
 * The Android app's Node (ADR 0211).
 *
 * The app is a WebView and a Kotlin shell around it, and it needs everything the desktop app's main
 * process does — the loopback origin, the local copy, the outbox, the peer — so it runs
 * the same code: `core.ts`, in a Node the APK carries, started by the Kotlin side as a child process.
 * What Electron gave the desktop app, the Kotlin side gives this, over two pipes:
 *
 * - **stdin**, one JSON object per line. The first is the launch — where the files dir is, where the
 *   shell was unpacked, and the key the Android keystore unwrapped for this launch. After that,
 *   commands: the network changed, a push token arrived, run a background pass, the window came to
 *   the front or went away, answer a question, stop.
 * - **stdout**, the same shape the other way: the origin is serving, load this URL, draw this
 *   notification, here is the account's push key, ask the person this. Nothing else may write to it,
 *   which is why the logger writes to a file only.
 *
 * And the window reaches it over HTTP, on its own origin: `/__native/invoke` is the bridge
 * (`window.note` in the page is a shim Kotlin injects at document start), and `/__native/events` is
 * what `ipcRenderer.on` was, as server-sent events.
 */

interface Launch {
    userData: string;
    bundledShell: string;
    /** 32 bytes, base64: the key this launch seals secrets with, held by the Android keystore. */
    key: string;
    isPackaged: boolean;
    version: string;
    /** What Settings calls this device, and what the push registration is labelled. */
    device: string;
}

type Command =
    | { type: "metered"; value: boolean | null }
    | { type: "push-token"; token: string }
    | { type: "foreground"; value: boolean }
    | { type: "pass"; id: string; budgetMs: number }
    | { type: "notification-activated"; id: string; containerId?: string }
    | { type: "share"; share: unknown }
    | { type: "answer"; id: string; value: unknown }
    | { type: "resume" }
    | { type: "stop" };

function send(message: Record<string, unknown>): void {
    process.stdout.write(`${JSON.stringify(message)}\n`);
}

/**
 * What Electron's `safeStorage` is on the desktop, with the Android keystore behind it.
 *
 * The keystore holds an AES key that never leaves it; Kotlin uses it to unwrap a second key at every
 * launch and hands that to this process on stdin, never on a command line or in a file. Everything
 * that `safeStorage` sealed on the desktop — the refresh cookie, the store's own key — is sealed
 * with it here, so an extracted files dir is ciphertext without the phone.
 */
function keyBox(key: Buffer): SecretBox {
    return {
        isEncryptionAvailable: () => key.length === 32,
        encryptString(plain: string): Buffer {
            const nonce = randomBytes(12);
            const cipher = createCipheriv("aes-256-gcm", key, nonce);
            const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
            return Buffer.concat([nonce, cipher.getAuthTag(), body]);
        },
        decryptString(sealed: Buffer): string {
            const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12));
            decipher.setAuthTag(sealed.subarray(12, 28));
            return Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString("utf8");
        }
    };
}

async function readLaunch(lines: AsyncIterator<string>): Promise<Launch> {
    const first = await lines.next();
    if (first.done) {
        throw new Error("The app closed the pipe before saying how to start");
    }
    // Checked, and said plainly when wrong: the first line is the only one that is not a command, and
    // a command arriving first once looked like `join` failing on `undefined` (host test 8).
    let launch: Partial<Launch> & { type?: unknown };
    try {
        launch = JSON.parse(first.value) as Partial<Launch> & { type?: unknown };
    } catch {
        throw new Error("The app's first line was not JSON");
    }
    if (
        typeof launch.userData !== "string" ||
        typeof launch.key !== "string" ||
        typeof launch.bundledShell !== "string"
    ) {
        throw new Error(
            `The app's first line was not a launch (${typeof launch.type === "string" ? `a "${launch.type}" command` : `keys: ${Object.keys(launch).join(", ")}`})`
        );
    }
    return launch as Launch;
}

async function main(): Promise<void> {
    const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
    const lines = input[Symbol.asyncIterator]();
    const launch = await readLaunch(lines);
    const log = createLogger({
        level: launch.isPackaged ? "info" : "debug",
        file: join(launch.userData, "logs", "android.log"),
        console: false
    });
    routeProcessOutput(log);

    // --- the questions the core puts to the person, answered by the app -------------------------
    const { asked, ask } = questionsForTheApp();

    const push = new PushRegistration(log, launch.device, send);
    // What the app schedules its background job by: Android should not even start it on mobile data
    // unless somebody said it may (ADR 0211).
    const tellSettings = (): void => send({ type: "settings", meteredSync: core.session?.meteredSync() === true });

    // --- the window's half of `ipcRenderer.on`: server-sent events ------------------------------
    const listeners = new Set<ServerResponse>();
    const broadcast = eventBroadcaster(listeners, push, () => {
        tellSettings();
        // The metered switch, or the network under it, may have changed what is allowed.
        considerHeadlessSoon?.();
    });

    const state: HostState = { foreground: false, passes: 0, headless: undefined };
    /** Set once the origin is up; see `considerHeadless`. */
    // eslint-disable-next-line prefer-const -- assigned further down (oxlint 1.91 misses it)
    let considerHeadlessSoon: (() => void) | undefined;

    const invoke = (channel: string, payload: unknown): Promise<unknown> => invokeCore(channel, payload, launch, push);
    const native = (request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> =>
        serveNative(request, response, url, { listeners, invoke, log });

    const running = await startCore({
        userData: launch.userData,
        isPackaged: launch.isPackaged,
        bundledShell: launch.bundledShell,
        box: keyBox(Buffer.from(launch.key, "base64")),
        log,
        broadcast,
        confirmServerChange: async (from, to) => (await ask({ type: "confirm-server", from, to })) === true,
        // A snapshot is a folder the desktop app writes; the phone's is its own copy, and Android's
        // document picker hands back a content URI rather than a path. Not offered — the shim leaves
        // `survival` out of the bridge.
        chooseDirectory: async () => undefined,
        showShell: async (shell) => send({ type: "load", url: shell }),
        reloadShell: (shell) => send({ type: "load", url: shell }),
        native
    });

    sendReady(running);
    tellSettings();
    refreshShellBehindTheWindow();

    const considerHeadless = (): void => considerHeadlessWindow(state, running, log);
    considerHeadlessSoon = considerHeadless;
    setAway(!state.foreground);
    considerHeadless();

    const context: CommandContext = { state, log, push, asked, broadcast, considerHeadless };
    await readCommands(lines, context);
    await shutdown(log);
}

/** The core's questions to the person: `ask` sends one to the app; its `answer` command resolves it from `asked`. */
function questionsForTheApp(): {
    asked: Map<string, (value: unknown) => void>;
    ask: (question: Record<string, unknown>) => Promise<unknown>;
} {
    const asked = new Map<string, (value: unknown) => void>();
    const ask = (question: Record<string, unknown>): Promise<unknown> =>
        new Promise((resolve) => {
            const id = randomUUID();
            asked.set(id, resolve);
            send({ ...question, id });
        });
    return { asked, ask };
}

/**
 * The core's `broadcast`: every event goes to each open event stream; a welcome from the server also
 * registers for pushes, and an offline change calls `onOfflineChanged`.
 */
function eventBroadcaster(
    listeners: Set<ServerResponse>,
    push: PushRegistration,
    onOfflineChanged: () => void
): (channel: string, ...args: unknown[]) => void {
    return (channel: string, ...args: unknown[]): void => {
        const frame = `data: ${JSON.stringify({ channel, args })}\n\n`;
        for (const listener of listeners) {
            listener.write(frame);
        }
        if (channel === "note:server-changed" && args[0] === true) {
            void push.register();
        }
        if (channel === "note:offline-changed") {
            onOfflineChanged();
        }
    };
}

/** Tells the app the origin is serving, and which URL its window opens on. */
function sendReady(running: { url: string; port: number }): void {
    // With no server yet, the window opens on the first-run page, exactly as the desktop's does; the
    // navigation carries the launch secret either way, which is what earns the page its cookie.
    const first = new URL(running.url);
    if (!core.session?.serverUrl()) {
        first.pathname = "/__setup";
    }
    send({ type: "ready", url: first.toString(), port: running.port });
}

/**
 * A window of its own **for the length of a background pass**. See `headless.ts`.
 *
 * Only then, because only then is there a network to use. Android cuts a cached app off the
 * network (DNS included) seconds after it leaves the screen and freezes it a few minutes later
 * (host tests 6 and 10); a WorkManager job is what lifts both. A window opened outside one dialled
 * into nothing, six times, and marked a healthy server as slow for failures that were Android's.
 * Inside a pass the refresh it starts with is also safe from the kill that a swipe is: the job
 * holds the process until the pass is over (host test 5 was a refresh cut off by one).
 */
function considerHeadlessWindow(
    state: HostState,
    running: { port: number; secret: string },
    log: ReturnType<typeof createLogger>
): void {
    const wanted = !state.foreground && state.passes > 0 && networkAllowed() && core.session?.serverUrl() !== undefined;
    if (wanted && !state.headless) {
        state.headless = new HeadlessWindow({ port: running.port, secret: running.secret, log });
        state.headless.start();
    } else if (!wanted && state.headless) {
        state.headless.stop();
        state.headless = undefined;
    }
}

/** The app's commands, one per line, until it says `stop` or its pipe closes. */
async function readCommands(lines: AsyncIterator<string>, context: CommandContext): Promise<void> {
    const { log } = context;
    for (;;) {
        const next = await lines.next();
        if (next.done) {
            // The app went, and its pipe with it. Close the copy in order, as a quit would.
            break;
        }
        let command: Command;
        try {
            command = JSON.parse(next.value) as Command;
        } catch {
            log.warn({ line: next.value.slice(0, 80) }, "not a command");
            continue;
        }
        if (runCommand(command, context)) {
            return;
        }
    }
}

/** What the command loop and the headless window decide by: whether the app is on screen, and passes. */
interface HostState {
    foreground: boolean;
    /** Background passes running now. */
    passes: number;
    headless: HeadlessWindow | undefined;
}

/** Everything one command from the app may act on. */
interface CommandContext {
    state: HostState;
    log: ReturnType<typeof createLogger>;
    push: PushRegistration;
    asked: Map<string, (value: unknown) => void>;
    broadcast: (channel: string, ...args: unknown[]) => void;
    considerHeadless: () => void;
}

/**
 * Keeps stdout for the protocol: `console.*` and anything uncaught go to the log, and the TLS roots
 * and HTTP dispatcher are set before the first connection.
 */
function routeProcessOutput(log: ReturnType<typeof createLogger>): void {
    // `console.*` would write to stdout, which is the protocol. Anything a dependency says goes to
    // the log instead of corrupting a line the app is parsing.
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
        // eslint-disable-next-line no-console
        console[level] = (...args: unknown[]) => log.info({ console: level }, args.map(String).join(" "));
    }
    process.on("uncaughtException", (error) => log.error({ err: error }, "uncaught"));
    process.on("unhandledRejection", (error) => log.error({ err: error }, "unhandled rejection"));
    // **Node's own roots, said explicitly** (2026-10-24). Termux's Node 24.22.1 checks a handshake
    // against OpenSSL's store only — `$PREFIX/etc/tls/certs`, a Termux path that does not exist in
    // this app — so APK 1.0.14 refused every server with `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`, while
    // 24.18.0 used the bundled list. `getCACertificates("default")` still answered 118 in the failing
    // run, so it is no evidence either way; only setting the list makes the handshake use it. Before
    // the first connection: a context already made keeps the list it was made with.
    setDefaultCACertificates(getCACertificates("bundled"));
    // HTTP/1.1, as on the desktop (`src/main.ts` says why).
    setGlobalDispatcher(new Agent({ allowH2: false, connect: verifiedConnector() }));
}

/** One bridge call from the window, answered by the core. The Android half of `ipcMain.handle`. */
async function invokeCore(channel: string, payload: unknown, launch: Launch, push: PushRegistration): Promise<unknown> {
    switch (channel) {
        case "configure":
            return configure(payload);
        case "offline":
            return offline(payload);
        case "outbox":
            return outboxCommand(payload);
        case "server":
            return core.serverOnline;
        case "info":
            return {
                contract: nativeContract,
                version: launch.version,
                platform: "android",
                node: process.versions.node,
                server: core.session?.serverUrl() ?? null,
                outdated: core.shellSource?.outdated ?? null,
                update: { state: "unsupported", reason: "The Android app is updated by installing a new one." }
            };
        case "notify":
            notify(payload);
            return { shown: true };
        case "notify-close": {
            // `null` is every one; otherwise the ids, which are the notifications' own tags.
            const ids = Array.isArray(payload) ? payload.filter((id): id is string => typeof id === "string") : null;
            send({ type: "notify-close", ids });
            return null;
        }
        case "push":
            return push.status();
        // What another app shared into this one (`share.ts`), and the shell saying it is placed.
        case "shares":
            return listShares();
        case "share-done":
            await finishShare(payload);
            return null;
        default:
            return { ok: false, message: "This app cannot do that." };
    }
}

/** A notification for the app to draw, from the window's `notify` call. */
function notify(payload: unknown): void {
    const input = (payload ?? {}) as Record<string, unknown>;
    send({
        type: "notify",
        notification: {
            id: typeof input.id === "string" ? input.id : "",
            title: typeof input.title === "string" ? input.title : "",
            ...(typeof input.body === "string" && { body: input.body }),
            ...(typeof input.containerId === "string" && { containerId: input.containerId })
        }
    });
}

/** The window's `/__native/*` requests: the event stream, a shared file, and the bridge. */
async function serveNative(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    bridge: {
        listeners: Set<ServerResponse>;
        invoke: (channel: string, payload: unknown) => Promise<unknown>;
        log: ReturnType<typeof createLogger>;
    }
): Promise<boolean> {
    if (url.pathname === "/__native/events" && request.method === "GET") {
        openEventStream(request, response, bridge.listeners);
        return true;
    }
    if (url.pathname.startsWith("/__native/share/") && request.method === "GET") {
        return serveShare(url.pathname, response);
    }
    if (url.pathname === "/__native/invoke" && request.method === "POST") {
        await answerInvoke(request, response, bridge);
        return true;
    }
    return false;
}

/** A server-sent event stream, which is what `ipcRenderer.on` is on this platform. */
function openEventStream(request: IncomingMessage, response: ServerResponse, listeners: Set<ServerResponse>): void {
    response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        connection: "keep-alive"
    });
    response.write(": hello\n\n");
    listeners.add(response);
    // A comment every half minute keeps the stream from being reaped by anything in the way.
    const keepAlive = setInterval(() => response.write(": ping\n\n"), 30_000);
    request.on("close", () => {
        clearInterval(keepAlive);
        listeners.delete(response);
    });
}

/** One `/__native/invoke` call, read whole and answered as JSON; a failure is an answer too. */
async function answerInvoke(
    request: IncomingMessage,
    response: ServerResponse,
    bridge: {
        invoke: (channel: string, payload: unknown) => Promise<unknown>;
        log: ReturnType<typeof createLogger>;
    }
): Promise<void> {
    const { invoke, log } = bridge;
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
        chunks.push(chunk as Buffer);
    }
    let answer: unknown;
    try {
        const { channel, payload } = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
            channel?: string;
            payload?: unknown;
        };
        // JSON has no `undefined`: the shim sends a call made with nothing as `null`, and the
        // core reads `null` as a value to apply ("that is not an offline setting").
        answer = await invoke(String(channel ?? ""), payload ?? undefined);
    } catch (error) {
        log.warn({ err: error }, "a bridge call failed");
        answer = { ok: false, message: "The app could not answer that." };
    }
    response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    // `undefined` has no JSON; the page's shim reads `null` back as it.
    response.end(JSON.stringify(answer ?? null));
}

/** One command from the app. True for `stop`, which the caller answers by shutting down. */
function runCommand(command: Command, context: CommandContext): boolean {
    const { state, push, asked, broadcast, considerHeadless } = context;
    switch (command.type) {
        case "metered":
            setMetered(command.value);
            considerHeadless();
            break;
        case "push-token":
            push.token = command.token;
            void push.register();
            break;
        case "foreground":
            state.foreground = command.value;
            setAway(!state.foreground);
            considerHeadless();
            if (state.foreground) {
                nudge();
            }
            break;
        case "resume":
            nudge();
            break;
        case "pass":
            startPass(command, context);
            break;
        case "notification-activated":
            // The container rides along so the shell can open it without first fetching the
            // list to find a row it may not hold (`Notifier.EXTRA_CONTAINER`).
            broadcast("note:notification-activated", command.id, command.containerId ?? null);
            break;
        case "share":
            if (receiveShare(command.share)) {
                broadcast("note:share");
            }
            break;
        case "answer":
            asked.get(command.id)?.(command.value);
            asked.delete(command.id);
            break;
        case "stop":
            return true;
    }
    return false;
}

/**
 * A background pass the app's job asked for: it counts as running (which is what opens the headless
 * window) until it settles, and the app hears `pass-done` either way.
 */
function startPass(command: Extract<Command, { type: "pass" }>, context: CommandContext): void {
    const { state, log, considerHeadless } = context;
    state.passes += 1;
    considerHeadless();
    state.headless?.wake();
    nudge();
    void backgroundPass(Date.now() + Math.max(10_000, command.budgetMs))
        .then(
            (result) => send({ type: "pass-done", id: command.id, ...result }),
            (error: unknown) => {
                log.warn({ err: error }, "the background pass failed");
                send({ type: "pass-done", id: command.id, outcome: "failed" });
            }
        )
        .finally(() => {
            state.passes -= 1;
            considerHeadless();
        });
}

async function shutdown(log: ReturnType<typeof createLogger>): Promise<void> {
    const closing = stopCore();
    await Promise.race([closing, new Promise((resolve) => setTimeout(resolve, 5_000))]);
    log.info("the copy is closed; exiting");
    send({ type: "stopped" });
    process.exit(0);
}

/**
 * This installation's registration for pushed notifications (ADR 0211).
 *
 * Asked again on every welcome from the server: it is cheap, it is what moves a token to whoever is
 * signed in now, and it is how a key the server had to make again reaches the phone. The answer's key
 * goes straight to the app, which keeps it in the keystore and opens pushes with it while this
 * process is not even running.
 */
class PushRegistration {
    token: string | undefined;
    private registered: { token: string; userId: string } | undefined;
    private last: { delivering: boolean; error?: string } | undefined;
    private busy = false;
    private saidNoToken = false;

    constructor(
        private readonly log: ReturnType<typeof createLogger>,
        private readonly device: string,
        private readonly tell: (message: Record<string, unknown>) => void
    ) {}

    status(): { available: boolean; registered: boolean; delivering: boolean | null; error?: string } {
        return {
            available: this.token !== undefined,
            registered: this.registered !== undefined,
            delivering: this.last?.delivering ?? null,
            ...(this.last?.error && { error: this.last.error })
        };
    }

    /**
     * Where and as whom to register now, or undefined when not now: no token, no network allowed,
     * not signed in yet, a registration already running, or this token already registered for this user.
     */
    private target(): { server: string; user: User; bearer: string } | undefined {
        const server = core.session?.serverUrl();
        const user = core.session?.user();
        const bearer = core.token;
        if (!this.token) {
            // No FCM token is not a failure of this call: a build without google-services.json has
            // no Firebase, so there is nothing to register (ADR 0211). Said once, not per welcome.
            if (!this.saidNoToken) {
                this.saidNoToken = true;
                this.log.info("not registering for pushed notifications: this build has no Firebase token");
            }
            return undefined;
        }
        if (!networkAllowed()) {
            // Off the screen on a metered connection: tried again at the next welcome (ADR 0211).
            return undefined;
        }
        if (!server || !user || !bearer || this.busy) {
            this.log.debug(
                { server: Boolean(server), user: Boolean(user), bearer: Boolean(bearer) },
                "not registering for pushed notifications yet"
            );
            return undefined;
        }
        if (this.registered?.token === this.token && this.registered.userId === user.id) {
            return undefined;
        }
        return { server, user, bearer };
    }

    async register(): Promise<void> {
        const target = this.target();
        if (!target || !this.token) {
            return;
        }
        const { server, user, bearer } = target;
        this.busy = true;
        try {
            const response = await fetch(new URL(routeUrl("pushDevicesCreate"), server), {
                method: "POST",
                headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
                body: JSON.stringify({ platform: "android", token: this.token, label: this.device }),
                signal: AbortSignal.timeout(15_000)
            });
            if (!response.ok) {
                // A server older than push answers 404, which is its way of saying it has none.
                this.last = {
                    delivering: false,
                    error:
                        response.status === 404 ? "This server cannot push notifications." : `HTTP ${response.status}`
                };
                this.log.warn({ status: response.status }, "the push registration was refused");
                return;
            }
            const answer = (await response.json()) as {
                key: { id: string; secret: string };
                delivering: boolean;
            };
            this.registered = { token: this.token, userId: user.id };
            this.last = { delivering: answer.delivering };
            this.tell({ type: "push-key", userId: user.id, key: answer.key, delivering: answer.delivering });
            this.log.info({ delivering: answer.delivering }, "registered for pushed notifications");
        } catch (error) {
            this.last = { delivering: false, error: "Could not reach the server." };
            this.log.warn({ err: error }, "could not register for pushed notifications");
        } finally {
            this.busy = false;
        }
    }
}

main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exit(1);
});
