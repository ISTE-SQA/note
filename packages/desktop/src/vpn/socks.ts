import { connect as connectTcp, type Socket } from "node:net";
import { connect as connectTls, type TLSSocket } from "node:tls";
import { Agent as HttpsAgent, type AgentOptions, type RequestOptions } from "node:https";
import type { Duplex } from "node:stream";
import { Agent, buildConnector, type Dispatcher } from "undici";

/**
 * Reaching the server through the tunnel (ADR 0048).
 *
 * `note-tunnel` offers what it has as a SOCKS5 proxy on loopback, guarded by a password it was given
 * at launch. Everything here is the other side of that: three ways of dialling through it, one for
 * each way this process talks to a server.
 *
 * Nothing rewrites a URL. The point of a proxy rather than a forwarded port is that the request keeps
 * saying what it means — the same host in the URL, the `Host` header, the SNI and the certificate
 * check — and only the route underneath it changes.
 */

export interface ProxyEndpoint {
    port: number;
    username: string;
    password: string;
}

const socksVersion = 0x05;
const authVersion = 0x01;
const methodUserPass = 0x02;
const commandConnect = 0x01;
const addressDomain = 0x03;

/** What the proxy says when it will not do it, in words rather than in numbers. */
const refusals: Record<number, string> = {
    0x01: "the tunnel failed",
    0x02: "the tunnel is not allowed to reach that address",
    0x03: "the university network has no route to it",
    0x04: "the host could not be reached through the tunnel",
    0x05: "the connection was refused",
    0x06: "the connection timed out",
    0x07: "the proxy does not support that",
    0x08: "the address type is not supported"
};

/**
 * Opens a TCP connection to `host:port` through the tunnel.
 *
 * The host is sent as a name, not as an address: a name inside the university may not resolve outside
 * it, and one that resolves both ways may resolve to something only reachable from inside. Looking it
 * up here would answer the wrong question.
 */
export function socksConnect(endpoint: ProxyEndpoint, host: string, port: number): Promise<Socket> {
    return new Promise((resolve, reject) => {
        const socket = connectTcp({ host: "127.0.0.1", port: endpoint.port });
        const reader = new ByteReader(socket);
        const fail = (reason: string) => {
            socket.destroy();
            reject(new Error(reason));
        };

        socket.once("error", (error: Error) => reject(error));
        socket.once("connect", () => {
            void (async () => {
                try {
                    socket.write(Buffer.from([socksVersion, 1, methodUserPass]));
                    const greeting = await reader.read(2);
                    if (greeting[0] !== socksVersion || greeting[1] !== methodUserPass) {
                        fail("the tunnel would not take a password");
                        return;
                    }

                    const username = Buffer.from(endpoint.username, "utf8");
                    const password = Buffer.from(endpoint.password, "utf8");
                    socket.write(
                        Buffer.concat([
                            Buffer.from([authVersion, username.length]),
                            username,
                            Buffer.from([password.length]),
                            password
                        ])
                    );
                    const authenticated = await reader.read(2);
                    if (authenticated[1] !== 0x00) {
                        fail("the tunnel refused this app's own credential");
                        return;
                    }

                    const name = Buffer.from(host, "utf8");
                    const request = Buffer.concat([
                        Buffer.from([socksVersion, commandConnect, 0x00, addressDomain, name.length]),
                        name,
                        Buffer.from([port >> 8, port & 0xff])
                    ]);
                    socket.write(request);

                    const answer = await reader.read(4);
                    if (answer[1] !== 0x00) {
                        fail(refusals[answer[1]] ?? `the tunnel refused the connection (${answer[1]})`);
                        return;
                    }
                    // The bound address, which is of no use to anyone but has to be read off the
                    // stream before the connection is the connection.
                    const kind = answer[3];
                    const length = kind === 0x01 ? 4 : kind === 0x04 ? 16 : (await reader.read(1))[0];
                    await reader.read(length + 2);

                    resolve(reader.release());
                } catch (error) {
                    socket.destroy();
                    reject(error instanceof Error ? error : new Error(String(error)));
                }
            })();
        });
    });
}

/**
 * A dispatcher for `fetch`.
 *
 * Installed globally while the tunnel is up (`setGlobalDispatcher`), because *every* request this
 * process makes is to the server: the API proxy, the shell it downloads, the outbox draining. There
 * is no second destination to keep on the direct path, and a request that somehow had one would be
 * refused by the tunnel's own list of allowed addresses rather than quietly leaving through the wrong
 * door.
 */
export function tunnelDispatcher(endpoint: ProxyEndpoint): Dispatcher {
    const upgrade = buildConnector({});
    return new Agent({
        connect: (options, callback) => {
            const port = Number(options.port) || (options.protocol === "https:" ? 443 : 80);
            const host = options.hostname ?? "";
            socksConnect(endpoint, host, port).then(
                (socket) => {
                    if (options.protocol !== "https:") {
                        callback(null, socket);
                        return;
                    }
                    // undici's own connector does the TLS handshake over a socket it is handed, which
                    // is how its HTTP-proxy support works. Reusing it keeps the session cache, the
                    // ALPN list and the certificate checking exactly as they are without the tunnel.
                    upgrade({ ...options, httpSocket: socket }, callback);
                },
                (error: Error) => callback(error, null)
            );
        }
    });
}

/**
 * An agent for `ws` and anything else on `node:https`.
 *
 * `ws` takes an agent and asks it for a socket; the socket it is given here has already been through
 * the tunnel and, for `wss:`, through the TLS handshake as well.
 */
export class TunnelAgent extends HttpsAgent {
    constructor(
        private readonly endpoint: ProxyEndpoint,
        options?: AgentOptions
    ) {
        super(options);
    }

    override createConnection(
        options: RequestOptions,
        callback?: (error: Error | null, stream: Duplex) => void
    ): Duplex | null | undefined {
        const done = callback ?? ((): void => {});
        const host = options.host ?? "";
        const port = Number(options.port) || 443;
        const secure = options.protocol !== "http:";
        socksConnect(this.endpoint, host, port).then(
            (socket) => {
                if (!secure) {
                    done(null, socket);
                    return;
                }
                const servername = options.servername ?? host;
                const secured: TLSSocket = connectTls({ socket, servername, host, port });
                secured.once("error", (error) => done(error, secured));
                secured.once("secureConnect", () => done(null, secured));
            },
            (error: Error) => done(error, undefined as unknown as Duplex)
        );
        // The socket arrives through the callback: there is a proxy handshake in front of it, and
        // there is nothing to return synchronously.
        return undefined;
    }
}

/**
 * Reads exactly as many bytes as it is asked for, and then gets out of the way.
 *
 * The handshake is a few fixed-size reads, and `socket.read(n)` gives back nothing at all until that
 * many bytes have arrived, so this buffers instead. `release` hands back a socket with no listeners
 * of ours left on it and anything read too eagerly pushed back — which matters, because the first
 * bytes of the real conversation can arrive in the same packet as the last of the handshake.
 */
class ByteReader {
    private buffered: Buffer = Buffer.alloc(0);
    private waiting?: { wanted: number; resolve: (value: Buffer) => void; reject: (error: Error) => void };

    constructor(private readonly socket: Socket) {
        socket.on("data", this.onData);
        socket.on("end", this.onEnd);
    }

    private onData = (chunk: Buffer): void => {
        this.buffered = Buffer.concat([this.buffered, chunk]);
        this.settle();
    };

    private onEnd = (): void => {
        this.waiting?.reject(new Error("the tunnel closed the connection during the handshake"));
        this.waiting = undefined;
    };

    private settle(): void {
        if (this.waiting && this.buffered.length >= this.waiting.wanted) {
            const { wanted, resolve } = this.waiting;
            this.waiting = undefined;
            const taken = this.buffered.subarray(0, wanted);
            this.buffered = this.buffered.subarray(wanted);
            resolve(taken);
        }
    }

    read(wanted: number): Promise<Buffer> {
        if (wanted === 0) {
            return Promise.resolve(Buffer.alloc(0));
        }
        return new Promise((resolve, reject) => {
            this.waiting = { wanted, resolve, reject };
            this.settle();
        });
    }

    release(): Socket {
        this.socket.off("data", this.onData);
        this.socket.off("end", this.onEnd);
        if (this.buffered.length > 0) {
            this.socket.unshift(this.buffered);
        }
        return this.socket;
    }
}
