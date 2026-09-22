import { createServer, type Server, type Socket } from "node:net";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import { Session } from "../src/session.js";
import { socksConnect } from "../src/vpn/socks.js";
import { Tunnel, VpnRoute } from "../src/vpn/tunnel.js";
import { buildTarget } from "../src/vpn/binary.js";
import { tempDir } from "./harness/tmp.js";

/**
 * The app's half of the VPN (ADR 0048).
 *
 * The tunnel itself — the protocol, the network stack, the proxy — is tested in Go, against a gateway
 * that speaks the real exchange (`packages/desktop/tunnel/tunnel_test.go`). What is worth pinning
 * here is the part written in this language: that the proxy is spoken to correctly, that a password
 * is kept the way the rest of this app keeps a credential, and that the supervisor's rules hold —
 * a refusal is not retried for ever, and `auto` stands down when the server can be reached anyway.
 */

const log = createLogger({ level: "error", console: false });

function box(available = true) {
    return {
        isEncryptionAvailable: () => available,
        encryptString: (plain: string) => Buffer.from(`enc:${plain}`, "utf8"),
        decryptString: (encrypted: Buffer) => {
            const value = encrypted.toString("utf8");
            if (!value.startsWith("enc:")) {
                throw new Error("not ours");
            }
            return value.slice(4);
        }
    };
}

const fresh = (): string => join(tempDir("note-vpn-"), "session.json");

const closing: (Server | Tunnel | VpnRoute)[] = [];
afterEach(() => {
    for (const thing of closing.splice(0)) {
        if (thing instanceof Tunnel || thing instanceof VpnRoute) {
            thing.stop();
        } else {
            thing.close();
        }
    }
});

// --- the proxy -------------------------------------------------------------------------------------

/** A SOCKS5 server that answers exactly as `note-tunnel` does, and then echoes. */
function proxy(options: { password: string; allow: string }): Promise<{ port: number; refused: string[] }> {
    const refused: string[] = [];
    const server = createServer((socket: Socket) => {
        let step = 0;
        let pending = Buffer.alloc(0);
        socket.on("data", (chunk) => {
            pending = Buffer.concat([pending, chunk]);
            if (step === 0 && pending.length >= 2 + pending[1]!) {
                pending = pending.subarray(2 + pending[1]!);
                socket.write(Buffer.from([0x05, 0x02]));
                step = 1;
                return;
            }
            if (step === 1) {
                const userLength = pending[1]!;
                const passLength = pending[2 + userLength]!;
                const password = pending.subarray(3 + userLength, 3 + userLength + passLength).toString();
                pending = pending.subarray(3 + userLength + passLength);
                if (password !== options.password) {
                    socket.write(Buffer.from([0x01, 0x01]));
                    socket.end();
                    return;
                }
                socket.write(Buffer.from([0x01, 0x00]));
                step = 2;
                return;
            }
            if (step === 2) {
                const nameLength = pending[4]!;
                const host = pending.subarray(5, 5 + nameLength).toString();
                const port = pending.readUInt16BE(5 + nameLength);
                pending = pending.subarray(7 + nameLength);
                const destination = `${host}:${port}`;
                if (destination !== options.allow) {
                    refused.push(destination);
                    socket.write(Buffer.from([0x05, 0x02, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
                    socket.end();
                    return;
                }
                // The reply and the first bytes of the conversation in one packet, which is the case
                // a reader that keeps its own buffer has to get right.
                socket.write(
                    Buffer.concat([
                        Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]),
                        Buffer.from("inside", "utf8")
                    ])
                );
                step = 3;
                return;
            }
            socket.write(pending);
            pending = Buffer.alloc(0);
        });
        socket.on("error", () => {});
    });
    closing.push(server);
    return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            resolve({ port: (server.address() as { port: number }).port, refused });
        });
    });
}

describe("reaching the server through the tunnel", () => {
    it("connects, and loses nothing that arrived with the handshake", async () => {
        const { port } = await proxy({ password: "opensesame", allow: "note.example.org:443" });
        const socket = await socksConnect({ port, username: "note", password: "opensesame" }, "note.example.org", 443);

        const first = await new Promise<Buffer>((resolve) => socket.once("data", resolve));
        // Written by the proxy in the same packet as its reply: a client that read a fixed number of
        // bytes and threw the rest away would start the conversation having eaten this.
        expect(first.toString()).toBe("inside");
        socket.destroy();
    });

    it("says so when the proxy refuses this app's own credential", async () => {
        const { port } = await proxy({ password: "opensesame", allow: "note.example.org:443" });
        await expect(
            socksConnect({ port, username: "note", password: "wrong" }, "note.example.org", 443)
        ).rejects.toThrow(/credential/);
    });

    it("carries the name rather than an address, so the far side resolves it", async () => {
        const { port, refused } = await proxy({ password: "opensesame", allow: "note.example.org:443" });
        await expect(
            socksConnect({ port, username: "note", password: "opensesame" }, "intranet.example.org", 443)
        ).rejects.toThrow(/not allowed/);
        expect(refused).toEqual(["intranet.example.org:443"]);
    });
});

// --- the password ----------------------------------------------------------------------------------

describe("the VPN password", () => {
    it("is sealed by the operating system, and never written in the clear", () => {
        const file = fresh();
        const session = new Session(file, box(), log);
        session.setVpn(
            { mode: "auto", gateway: "vpn1.example.org", group: "", username: "ac000000" },
            "hunter2"
        );

        expect(session.vpnPassword()).toBe("hunter2");
        expect(readFileSync(file, "utf8")).not.toContain("hunter2");
    });

    it("is refused rather than stored in the clear when there is no keyring", () => {
        const session = new Session(fresh(), box(false), log);
        const answer = session.setVpn({ mode: "auto", gateway: "g", group: "", username: "u" }, "hunter2");

        expect(answer.ok).toBe(false);
        expect(session.vpnPassword()).toBeUndefined();
    });

    it("survives a change of server, because it is about the network and not about the server", () => {
        const file = fresh();
        const session = new Session(file, box(), log);
        session.setServerUrl("https://note.example.org");
        session.setVpn({ mode: "always", gateway: "g", group: "", username: "u" }, "hunter2");

        session.setServerUrl("https://other.example.org");

        expect(session.vpn().mode).toBe("always");
        expect(session.vpnPassword()).toBe("hunter2");
    });

    it("is forgotten when asked, and only then", () => {
        const session = new Session(fresh(), box(), log);
        session.setVpn({ mode: "auto", gateway: "g", group: "", username: "u" }, "hunter2");

        // An empty box in the settings pane means "leave it alone", not "delete it".
        session.setVpn({ mode: "auto", gateway: "g", group: "", username: "other" });
        expect(session.vpnPassword()).toBe("hunter2");

        session.setVpn({ mode: "off", gateway: "g", group: "", username: "u" }, null);
        expect(session.vpnPassword()).toBeUndefined();
    });
});

// --- the supervisor --------------------------------------------------------------------------------

/** A stand-in for `note-tunnel`: a script that says whatever the test needs it to say. */
function helper(lines: string[], { exit = 0, wait = false } = {}): string {
    const path = join(tempDir("note-helper-"), "helper.mjs");
    writeFileSync(
        path,
        `${lines.map((line) => `process.stdout.write(${JSON.stringify(`${line}\n`)});`).join("\n")}
${wait ? 'process.stdin.resume(); process.stdin.on("end", () => process.exit(0));' : `process.exit(${exit});`}
`
    );
    return path;
}

function sessionWith(mode: "off" | "auto" | "always", server: string): Session {
    const session = new Session(fresh(), box(), log);
    session.setServerUrl(server);
    session.setVpn({ mode, gateway: "vpn.example.org", group: "", username: "u" }, "hunter2");
    return session;
}

describe("deciding whether there should be a tunnel", () => {
    it("reads the port from the helper and reports the address it was given", async () => {
        const script = helper(['{"event":"listening","port":40404}', '{"event":"up","address":"10.1.2.3"}'], {
            wait: true
        });
        const spawned = new Tunnel(nodeWrapper(script), log);
        closing.push(spawned);

        const established = await spawned.connect(
            { mode: "always", gateway: "g", group: "", username: "u", password: "p", allow: ["a:443"] },
            () => {}
        );
        expect(established.endpoint.port).toBe(40404);
        expect(established.address).toBe("10.1.2.3");
    });

    it("does nothing at all when the mode is off", async () => {
        const session = sessionWith("off", "https://note.example.org");
        const route = new VpnRoute({
            session,
            binary: nodeWrapper(helper(['{"event":"listening","port":1}', '{"event":"up"}'], { wait: true })),
            log
        });
        closing.push(route);

        await route.refresh();
        expect(route.status().state).toBe("off");
    });

    it("stands down when the server can be reached without it", async () => {
        // Something answering on loopback stands in for being on the university network.
        const server = createServer(() => {});
        closing.push(server);
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const port = (server.address() as { port: number }).port;

        const session = sessionWith("auto", `http://127.0.0.1:${port}`);
        const route = new VpnRoute({
            session,
            binary: nodeWrapper(helper(['{"event":"listening","port":1}', '{"event":"up"}'], { wait: true })),
            log
        });
        closing.push(route);

        await route.refresh();
        expect(route.status().state).toBe("off");
    });

    it("connects when it cannot", async () => {
        // Port 1 on loopback: nothing is listening, and nothing can be.
        const session = sessionWith("auto", "http://127.0.0.1:1");
        const route = new VpnRoute({
            session,
            binary: nodeWrapper(
                helper(['{"event":"listening","port":40404}', '{"event":"up","address":"10.1.2.3"}'], {
                    wait: true
                })
            ),
            log
        });
        closing.push(route);

        await route.refresh();
        expect(route.status().state).toBe("up");
        expect(route.status().address).toBe("10.1.2.3");
    });

    it("does not keep retrying a password the gateway has refused", async () => {
        const session = sessionWith("always", "http://127.0.0.1:1");
        const route = new VpnRoute({
            session,
            binary: nodeWrapper(
                helper(['{"event":"failed","reason":"the gateway refused the sign-in: bad password","fatal":true}'], {
                    exit: 1
                })
            ),
            log
        });
        closing.push(route);

        await route.refresh();
        await new Promise((resolve) => setTimeout(resolve, 50));

        const status = route.status();
        expect(status.state).toBe("failed");
        expect(status.reason).toContain("refused the sign-in");
        // A wrong password will be wrong every time, and a gateway that is asked every second locks
        // the account rather than letting anybody in.
        await new Promise((resolve) => setTimeout(resolve, 1_200));
        expect(route.status().reason).toContain("refused the sign-in");
    });

    it("stays down once it is stopped, rather than reconnecting to what was just shut down", async () => {
        const session = sessionWith("always", "http://127.0.0.1:1");
        const route = new VpnRoute({
            session,
            binary: nodeWrapper(
                helper(['{"event":"listening","port":40404}', '{"event":"up","address":"10.1.2.3"}'], {
                    wait: true
                })
            ),
            log
        });
        closing.push(route);
        await route.refresh();
        expect(route.status().state).toBe("up");

        route.stop();

        // The helper exiting is how the app finds out a tunnel has ended, and it looks exactly the
        // same whether the gateway dropped it or this app did. Quitting must not schedule a
        // reconnection to the session it has just closed.
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        expect(route.status().state).toBe("off");
    });

    it("is put down by a hold and comes back when it is released (ADR 0211)", async () => {
        const session = sessionWith("always", "http://127.0.0.1:1");
        const route = new VpnRoute({
            session,
            binary: nodeWrapper(
                helper(['{"event":"listening","port":40404}', '{"event":"up","address":"10.1.2.3"}'], {
                    wait: true
                })
            ),
            log
        });
        closing.push(route);
        await route.refresh();
        expect(route.status().state).toBe("up");

        // The Android app five minutes off the screen.
        await route.hold("idle");
        expect(route.status().state).toBe("off");
        expect(route.status().reason).toContain("five minutes");
        // Neither the retry ladder nor a settings refresh brings it back while held.
        await route.refresh();
        await new Promise((resolve) => setTimeout(resolve, 1_200));
        expect(route.status().state).toBe("off");

        await route.hold(undefined);
        expect(route.status().state).toBe("up");
    });

    it("reports what the gateway said when it will not connect", async () => {
        const session = sessionWith("always", "http://127.0.0.1:1");
        const route = new VpnRoute({
            session,
            binary: nodeWrapper(helper(['{"event":"failed","reason":"cannot reach the VPN gateway"}'], { exit: 1 })),
            log
        });
        closing.push(route);

        await route.refresh();
        expect(route.status().reason).toContain("cannot reach the VPN gateway");
    });

    it("has no VPN at all when the helper was not built for this platform", async () => {
        const session = sessionWith("always", "http://127.0.0.1:1");
        const route = new VpnRoute({ session, log });
        closing.push(route);

        await route.refresh();
        expect(route.status().state).toBe("off");
        expect(route.agent()).toBeUndefined();
    });
});

describe("the helper itself", () => {
    // Built by `npm run tunnel:build`, and not checked in. Where it is absent this is skipped rather
    // than failed: a working tree without a Go toolchain is a supported thing to have.
    const binary = join(import.meta.dirname, "..", "tunnel", "bin", buildTarget(), "note-tunnel");
    const built = existsSync(binary);

    it.skipIf(!built)("is spoken to in a language it answers in", async () => {
        const session = new Session(fresh(), box(), log);
        session.setServerUrl("http://127.0.0.1:1");
        // Nothing is listening on port 1, so the gateway cannot be reached — which is the one failure
        // the real binary can be made to produce without a real gateway, and it comes back through
        // the same JSON that a success would.
        session.setVpn({ mode: "always", gateway: "127.0.0.1:1", group: "", username: "u" }, "p");
        const route = new VpnRoute({ session, binary, log });
        closing.push(route);

        await route.refresh();

        expect(route.status().state).toBe("failed");
        // Polled, because the two halves of a failure arrive separately: the process ends and the
        // line it wrote on the way out is parsed a tick later. `refresh()` is finished as soon as
        // the helper is gone, so reading the reason on the next line catches "the tunnel stopped
        // (exit 1)" whenever the machine was busy enough to schedule the exit before the read.
        await expect.poll(() => route.status().reason, { timeout: 5_000 }).toContain("cannot reach the VPN gateway");
    });
});

/**
 * Wraps a script so it can be spawned as though it were the helper.
 *
 * The real one is an executable taking no arguments, and `Tunnel` spawns it that way; on a machine
 * with a shell, the shortest thing that satisfies both is a one-line script.
 */
function nodeWrapper(script: string): string {
    const path = join(tempDir("note-wrap-"), "wrapper.sh");
    writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`, { mode: 0o755 });
    return path;
}
