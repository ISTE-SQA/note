import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { connect as connectTcp, type Socket } from "node:net";
import { connect as connectTls } from "node:tls";
import { setGlobalDispatcher, Agent } from "undici";
import type { Logger } from "../logger.js";
import type { Session } from "../session.js";
import { socksConnect, tunnelDispatcher, TunnelAgent, type ProxyEndpoint } from "./socks.js";
import type { VpnSettings, VpnState } from "./settings.js";

/**
 * The VPN, from the app's side (ADR 0048).
 *
 * Two objects, because there are two questions and they have different answers:
 *
 * - {@link Tunnel} runs one session. It starts `note-tunnel`, reads what it says, and stops.
 * - {@link VpnRoute} decides whether there should be a session at all, and puts the rest of the app
 *   on it when there is.
 *
 * The second one is where "connect automatically" lives, and it is deliberately more than a switch.
 * On the university network the VPN is not merely unnecessary, it is slower and it is one more thing
 * to break; away from it nothing works without it. So `auto` asks the only question that
 * distinguishes the two — can this machine open a connection to the server right now — and does
 * whichever the answer implies, again every minute, because a laptop is carried.
 */

/** A session that is carrying traffic, and the address the university gave this machine on it. */
interface Established {
    endpoint: ProxyEndpoint;
    address?: string;
}

interface Launch extends VpnSettings {
    password: string;
    /** `host:port` — the one destination the tunnel is allowed to dial. */
    allow: string[];
}

type Report =
    | { event: "listening"; port: number }
    | { event: "up"; address?: string; mtu?: number; dns?: string[] }
    | { event: "failed" | "down"; reason?: string; fatal?: boolean };

// --- one session -----------------------------------------------------------------------------------

export class Tunnel {
    private child?: ChildProcessWithoutNullStreams;
    private endpointValue?: ProxyEndpoint;

    constructor(
        private readonly binary: string,
        private readonly log: Logger
    ) {}

    endpoint(): ProxyEndpoint | undefined {
        return this.endpointValue;
    }

    /**
     * Starts a session and resolves when it can carry traffic, or rejects with what the gateway said.
     *
     * `onEnded` is for afterwards: a tunnel that has been up for an hour and then drops does not come
     * back through this promise, because nobody is waiting on it any more.
     */
    connect(launch: Launch, onEnded: (reason: string, fatal: boolean) => void): Promise<Established> {
        this.stop();
        const credential: ProxyEndpoint = {
            port: 0,
            username: "note",
            // Fresh every launch and never written down. Loopback is not private, and this is what
            // stops anything else on the machine using the university's network.
            password: randomBytes(24).toString("base64url")
        };

        return new Promise<Established>((resolve, reject) => {
            const child = spawn(this.binary, [], { stdio: ["pipe", "pipe", "pipe"] });
            this.child = child;
            let settled = false;
            let lastReason = "";
            let fatal = false;
            let address: string | undefined;

            const finish = (error?: Error): void => {
                if (settled) {
                    return;
                }
                settled = true;
                if (error) {
                    reject(error);
                } else {
                    resolve({ endpoint: credential, address });
                }
            };

            child.on("error", (error) => {
                this.log.error({ err: error }, "the tunnel could not be started");
                finish(error);
            });

            let pending = "";
            child.stdout.on("data", (chunk: Buffer) => {
                pending += chunk.toString("utf8");
                let newline = pending.indexOf("\n");
                while (newline >= 0) {
                    const line = pending.slice(0, newline).trim();
                    pending = pending.slice(newline + 1);
                    newline = pending.indexOf("\n");
                    if (!line) {
                        continue;
                    }
                    let report: Report;
                    try {
                        report = JSON.parse(line) as Report;
                    } catch {
                        continue;
                    }
                    switch (report.event) {
                        case "listening":
                            credential.port = report.port;
                            break;
                        case "up":
                            address = report.address;
                            this.endpointValue = credential;
                            this.log.info({ address: report.address }, "the tunnel is up");
                            finish();
                            break;
                        case "failed":
                        case "down":
                            lastReason = report.reason ?? "";
                            if (!settled) {
                                finish(new Error(lastReason || "the tunnel stopped"));
                            }
                            if (report.fatal) {
                                fatal = true;
                            }
                            break;
                    }
                }
            });

            // The helper's own diagnostics, which are about a network rather than about this app, and
            // are worth having in the log when someone asks why it will not connect.
            child.stderr.on("data", (chunk: Buffer) => {
                for (const line of chunk.toString("utf8").split("\n")) {
                    if (line.trim()) {
                        this.log.debug({ line: line.trim() }, "tunnel");
                    }
                }
            });

            child.on("exit", (code) => {
                this.endpointValue = undefined;
                // `stop` forgets the child before it exits, so this tells apart a session that ended
                // on its own from one this app ended. Only the first is worth reconnecting after:
                // otherwise quitting the app, or restarting the tunnel for a new server, would
                // schedule a reconnection to the thing that was just deliberately shut down.
                const unexpected = this.child === child;
                this.child = undefined;
                const reason = lastReason || `the tunnel stopped (exit ${code ?? "?"})`;
                finish(new Error(reason));
                if (unexpected) {
                    onEnded(reason, fatal);
                }
            });

            // The configuration goes down the pipe rather than into the arguments, because a command
            // line is readable by every other process the user is running and one of these fields is
            // their university password. Leaving stdin open afterwards is deliberate: the helper
            // treats end-of-file as "the app is gone" and closes the tunnel, so a crash here cannot
            // leave a VPN session open behind it.
            child.stdin.write(
                `${JSON.stringify({
                    gateway: launch.gateway,
                    group: launch.group,
                    username: launch.username,
                    password: launch.password,
                    socks: { username: credential.username, password: credential.password },
                    allow: launch.allow
                })}\n`
            );
        });
    }

    stop(): void {
        const child = this.child;
        this.child = undefined;
        this.endpointValue = undefined;
        if (!child) {
            return;
        }
        // Closing stdin is the polite way: the helper takes it as "the app is gone", says goodbye to
        // the gateway so the session is freed now rather than on a timeout, and exits.
        child.stdin.end();
        const kill = setTimeout(() => child.kill("SIGKILL"), 3000);
        child.once("exit", () => clearTimeout(kill));
    }
}

// --- the decision ----------------------------------------------------------------------------------

/** How long to wait after a session ends, before trying again. The last one repeats. */
const backoff = [1_000, 2_000, 5_000, 15_000, 60_000];

/** How often `auto` asks again whether the server can be reached without any of this. */
const rethinkEvery = 60_000;

export interface VpnRouteOptions {
    session: Session;
    /** Path to `note-tunnel`, or undefined where the app was built without it. */
    binary?: string;
    log: Logger;
    /** Told whenever the state a window would show has changed. */
    onChange?: () => void;
}

export class VpnRoute {
    private readonly tunnel?: Tunnel;
    private state: VpnState["state"] = "off";
    private address?: string;
    private reason?: string;
    private since?: string;
    private attempt = 0;
    private retry?: NodeJS.Timeout;
    private rethink?: NodeJS.Timeout;
    private starting?: Promise<void>;
    /** Set when the gateway refused the sign-in: trying again would only be refused again. */
    private stuck = false;

    constructor(private readonly options: VpnRouteOptions) {
        if (options.binary) {
            this.tunnel = new Tunnel(options.binary, options.log);
        }
    }

    /** For `ws`, and for anything else that dials with an agent. Undefined when the VPN is not up. */
    agent(): TunnelAgent | undefined {
        const endpoint = this.tunnel?.endpoint();
        return endpoint ? new TunnelAgent(endpoint) : undefined;
    }

    /**
     * A socket to `host:port`, through the tunnel if there is one and straight out if there is not.
     *
     * This is what the byte-for-byte WebSocket forward uses, which is the one place in the app that
     * makes a connection by hand rather than through `fetch` or `ws`.
     */
    async connect(host: string, port: number, secure: boolean): Promise<Socket> {
        const endpoint = this.tunnel?.endpoint();
        if (!endpoint) {
            return secure ? connectTls({ host, port, servername: host }) : connectTcp({ host, port });
        }
        const socket = await socksConnect(endpoint, host, port);
        return secure ? connectTls({ socket, host, port, servername: host }) : socket;
    }

    status(): VpnState {
        const settings = this.options.session.vpn();
        return {
            ...settings,
            credentialled: this.options.session.vpnPassword() !== undefined,
            keyring: this.options.session.canKeepSecrets(),
            state: this.state,
            address: this.address,
            reason: this.reason,
            since: this.since
        };
    }

    /**
     * Applies whatever the settings now say, and keeps applying it.
     *
     * Called at startup, whenever the settings change, and on a timer while the mode is `auto`. It is
     * safe to call at any time and does nothing when nothing needs to change.
     */
    async refresh(): Promise<void> {
        const settings = this.options.session.vpn();
        clearTimeout(this.rethink);

        if (!this.tunnel || settings.mode === "off" || !this.ready(settings)) {
            this.down(settings.mode === "off" ? undefined : this.reason);
            return;
        }

        if (settings.mode === "auto") {
            // Every minute, because the answer changes when a laptop is carried through the door.
            this.rethink = setTimeout(() => void this.refresh(), rethinkEvery);
            this.rethink.unref?.();
            if (await this.serverAnswersDirectly()) {
                if (this.state !== "off") {
                    this.options.log.info("the server can be reached without the VPN; standing down");
                }
                this.down();
                return;
            }
        }

        await this.up();
    }

    /** Forgets a refusal, so a corrected password is tried at once rather than never. */
    async reconsider(): Promise<void> {
        this.stuck = false;
        this.attempt = 0;
        clearTimeout(this.retry);
        await this.refresh();
    }

    stop(): void {
        clearTimeout(this.retry);
        clearTimeout(this.rethink);
        this.down();
    }

    private ready(settings: VpnSettings): boolean {
        return Boolean(settings.gateway && settings.username && this.options.session.vpnPassword());
    }

    /**
     * Brings the tunnel up.
     *
     * `server` is for the one case where there is not one saved yet: the first-run page asking
     * whether the address somebody just typed answers, which it cannot do from outside the university
     * without this. `force` is for the same call — an explicit attempt should be made even after a
     * refusal, because the reason for the refusal is what the person is in the middle of correcting.
     */
    async up(server?: URL, force = false): Promise<void> {
        if (!this.tunnel || (!force && (this.state === "up" || this.stuck))) {
            return;
        }
        if (force) {
            this.stuck = false;
            this.tunnel.stop();
        }
        if (this.starting) {
            return this.starting;
        }
        const settings = this.options.session.vpn();
        const password = this.options.session.vpnPassword();
        const saved = this.options.session.serverUrl();
        const target = server ?? (saved ? new URL(saved) : undefined);
        if (!password || !target) {
            return;
        }
        const port = Number(target.port || (target.protocol === "https:" ? 443 : 80));

        this.announce("connecting");
        this.starting = this.tunnel
            .connect(
                {
                    ...settings,
                    password,
                    // The only address it may dial. Everything else on the campus network stays as
                    // unreachable from this machine as it was before the tunnel existed.
                    allow: [`${target.hostname}:${port}`]
                },
                (reason, fatal) => this.ended(reason, fatal)
            )
            .then(({ endpoint, address }) => {
                this.attempt = 0;
                // Every `fetch` in this process is to the server, so the tunnel is simply the way out
                // from here on. It is put back the moment the tunnel goes.
                setGlobalDispatcher(tunnelDispatcher(endpoint));
                this.address = address;
                this.since = new Date().toISOString();
                this.reason = undefined;
                this.announce("up");
            })
            .catch((error: Error) => {
                this.reason = error.message;
                this.announce("failed");
            })
            .finally(() => {
                this.starting = undefined;
            });
        return this.starting;
    }

    private down(reason?: string): void {
        this.tunnel?.stop();
        if (this.state !== "off" || reason !== this.reason) {
            this.reason = reason;
            this.address = undefined;
            this.since = undefined;
            setGlobalDispatcher(new Agent());
            this.announce("off");
        }
    }

    private ended(reason: string, fatal: boolean): void {
        setGlobalDispatcher(new Agent());
        this.address = undefined;
        this.since = undefined;
        this.reason = reason;
        this.stuck = fatal;
        this.announce("failed");
        if (fatal) {
            this.options.log.warn({ reason }, "the VPN will not be retried until the settings change");
            return;
        }
        if (this.options.session.vpn().mode === "off") {
            return;
        }
        const wait = backoff[Math.min(this.attempt, backoff.length - 1)];
        this.attempt += 1;
        this.options.log.info({ reason, wait }, "the tunnel ended; trying again");
        clearTimeout(this.retry);
        this.retry = setTimeout(() => void this.refresh(), wait);
        this.retry.unref?.();
    }

    private announce(state: VpnState["state"]): void {
        if (state !== this.state) {
            // Said out loud, at last. Every one of these changes **where every request in this
            // process goes**, and none of them was in the log — so an app that had quietly put its
            // whole HTTP client behind a tunnel looked exactly like an app whose network had gone.
            this.options.log.info({ from: this.state, to: state, reason: this.reason }, "the VPN changed state");
        }
        this.state = state;
        this.options.onChange?.();
    }

    /**
     * Puts every request in this process back on the direct path.
     *
     * **The one thing this app does to itself that it cannot see.** `setGlobalDispatcher` replaces the
     * client every `fetch` uses, and if the thing it points at cannot carry traffic then every request
     * hangs while a socket opened earlier goes on working perfectly — an app insisting it cannot reach
     * a server that is demonstrably there. A tunnel whose helper started but whose far end is
     * unreachable does exactly that, and so does an HTTP client wedged for any other reason.
     *
     * Called only on evidence: the proxy has been failing *and* a bare socket to the server, dialled
     * directly, connects. That combination means the network is fine and the fault is on this side of
     * it, which is the same thing restarting the app fixes — this is that, without the restart.
     */
    /** Whether requests are going out directly. See the option of the same name on the origin. */
    direct(): boolean {
        return this.state !== "up";
    }

    resetHttp(why: string): void {
        this.options.log.warn({ why, tunnel: this.state }, "putting this app's HTTP client back on the direct path");
        setGlobalDispatcher(new Agent());
        if (this.state === "up") {
            // And stand the tunnel down, so `auto` gets to decide again from what is true now rather
            // than from what was true when it went up.
            this.down("requests were not getting through the tunnel");
        }
    }

    /**
     * Whether the server answers without the VPN.
     *
     * A TCP connection and nothing more: this is asking about the network, not about the server, and
     * an HTTP request would confuse "the server is broken" with "the server is elsewhere". It goes
     * out directly on purpose — even while the tunnel is up, which is what lets the app notice it is
     * back on the university network and stand down.
     */
    private serverAnswersDirectly(): Promise<boolean> {
        const server = this.options.session.serverUrl();
        if (!server) {
            return Promise.resolve(false);
        }
        const target = new URL(server);
        const port = Number(target.port || (target.protocol === "https:" ? 443 : 80));
        return new Promise((resolve) => {
            const socket = connectTcp({ host: target.hostname, port });
            const settle = (answered: boolean): void => {
                socket.destroy();
                resolve(answered);
            };
            socket.setTimeout(4000, () => settle(false));
            socket.once("connect", () => settle(true));
            socket.once("error", () => settle(false));
        });
    }
}
