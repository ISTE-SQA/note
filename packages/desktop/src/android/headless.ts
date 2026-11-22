import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import type { Logger } from "../logger.js";
import { launchCookie, launchHeader } from "../origin.js";

/**
 * A window with nothing on screen, for the Android app's background (ADR 0211).
 *
 * The peer in the middle signs in upstream with **a window's** token (`SyncGateway.token`): the
 * process holds the refresh cookie but the page holds the access token, which is right on a desktop,
 * where the last window hides rather than closes and keeps its socket. A phone has no hidden window —
 * Android stops a WebView's timers soon after it leaves the screen, and kills the app some time after
 * that — so the periodic job would wake a process whose socket nobody opened.
 *
 * So this process opens one, to its own origin, exactly as the shell does: a refresh through the
 * origin (which adds the cookie and serialises it against the page's own), a hello with the token that
 * came back, and a `reauth` whenever the server asks or the token is about to lapse. The gateway
 * cannot tell it from a shell, which is the point — nothing in the sync path needed to change.
 */

const refreshEveryMs = 10 * 60_000;

/** A window with nothing on screen, for the length of a background pass. See the module comment. */
export class HeadlessWindow {
    private socket: WebSocket | undefined;
    private timer: ReturnType<typeof setTimeout> | undefined;
    private stopped = false;
    /** A connect is waiting on its refresh; a second one would open a second socket. */
    private connecting = false;
    private readonly clientId = `android-${randomUUID().slice(0, 18)}`;

    constructor(private readonly options: { port: number; secret: string; log: Logger }) {}

    start(): void {
        void this.connect();
    }

    /**
     * Try now rather than at the next retry. Android 14 cuts a cached app off the network (DNS
     * included) soon after it leaves the screen, so this window's attempts in between fail and wait a
     * minute; a background pass is when the network is back, and waiting out that minute would make
     * the pass report the server unreachable.
     */
    wake(): void {
        if (!this.stopped && !this.connecting && this.socket?.readyState !== WebSocket.OPEN) {
            clearTimeout(this.timer);
            void this.connect();
        }
    }

    stop(): void {
        this.stopped = true;
        clearTimeout(this.timer);
        this.socket?.close();
        this.socket = undefined;
    }

    private async token(): Promise<string | undefined> {
        try {
            const response = await fetch(`http://127.0.0.1:${this.options.port}/api/auth/refresh`, {
                method: "POST",
                headers: { [launchHeader]: this.options.secret, "content-type": "application/json" },
                body: "{}",
                signal: AbortSignal.timeout(20_000)
            });
            // An answer the copy made up while the server was away is a token no server takes; the
            // gateway would ignore it, so it is not worth a hello.
            if (!response.ok || response.headers.get("x-note-offline") === "1") {
                return undefined;
            }
            return ((await response.json()) as { accessToken?: string }).accessToken;
        } catch (error) {
            this.options.log.debug({ err: error }, "the headless window could not refresh");
            return undefined;
        }
    }

    private later(ms: number): void {
        clearTimeout(this.timer);
        if (!this.stopped) {
            this.timer = setTimeout(() => void this.connect(), ms);
            this.timer.unref?.();
        }
    }

    private async connect(): Promise<void> {
        if (this.stopped) {
            return;
        }
        this.connecting = true;
        const token = await this.token().finally(() => {
            this.connecting = false;
        });
        if (!token || this.stopped) {
            this.later(60_000);
            return;
        }
        if (this.socket?.readyState === WebSocket.OPEN) {
            this.socket.send(JSON.stringify({ channel: "system", type: "reauth", accessToken: token }));
            this.later(refreshEveryMs);
            return;
        }
        const socket = new WebSocket(`ws://127.0.0.1:${this.options.port}/api/ws`, {
            headers: { cookie: `${launchCookie}=${this.options.secret}`, [launchHeader]: this.options.secret }
        });
        this.socket = socket;
        socket.on("open", () => {
            socket.send(
                JSON.stringify({ channel: "system", type: "hello", accessToken: token, clientId: this.clientId })
            );
            this.options.log.info("the headless window said hello");
        });
        socket.on("message", (data: WebSocket.RawData) => {
            try {
                const frame = JSON.parse(data.toString()) as { channel?: string; type?: string };
                if (frame.channel === "system" && frame.type === "reauthRequired") {
                    void this.connect();
                }
            } catch {
                // Binary sync frames; not this window's business.
            }
        });
        socket.on("close", () => {
            if (this.socket === socket) {
                this.socket = undefined;
                this.later(15_000);
            }
        });
        socket.on("error", () => socket.close());
        this.later(refreshEveryMs);
    }
}
