import { createServer, type Server, type Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ImapMailProvider, tlsInsecure } from "../service/imap.js";
import { readSettings, type MailAccountSettings } from "../service/provider.js";

/**
 * Which shape of TLS a submission port wants, and what happens when the account says the other one.
 *
 * 465 expects the handshake before anything else; 587 expects a plaintext conversation upgraded by
 * `STARTTLS`. Both are encrypted, which is why the setting is so easy to answer wrongly — and the
 * failure it produces is an OpenSSL sentence about record headers that names neither the port nor the
 * checkbox. These are about the two halves of not making somebody read it: a default taken from the
 * port, and a first attempt that corrects itself on the wire.
 */

/**
 * A plaintext SMTP server that accepts one mail and remembers it.
 *
 * Enough of RFC 5321 to get from `220` to `250 OK`, and deliberately no `STARTTLS` in its `EHLO`
 * capabilities — that is what the local test server (GreenMail's plain port) also does, and it is why
 * `MAIL_TLS_INSECURE` has to be set for these to reach the end.
 */
function plaintextSmtp(options: { auth?: boolean } = {}): Promise<{
    port: number;
    connections: () => number;
    delivered: () => string[];
    /** Every command verb the server was sent, in order — how a test sees whether `AUTH` went out. */
    verbs: () => string[];
    close: () => Promise<void>;
}> {
    let opened = 0;
    const verbs: string[] = [];
    const bodies: string[] = [];
    const live = new Set<Socket>();
    const server: Server = createServer((socket: Socket) => {
        opened += 1;
        live.add(socket);
        socket.on("close", () => live.delete(socket));
        let buffered = "";
        let inData = false;
        let body = "";
        socket.write("220 test ESMTP\r\n");
        socket.on("data", (chunk) => {
            buffered += chunk.toString("utf8");
            let line: string;
            while (buffered.includes("\r\n")) {
                [line, buffered] = [
                    buffered.slice(0, buffered.indexOf("\r\n")),
                    buffered.slice(buffered.indexOf("\r\n") + 2)
                ];
                if (inData) {
                    if (line === ".") {
                        inData = false;
                        bodies.push(body);
                        socket.write("250 OK queued\r\n");
                    } else {
                        body += `${line}\n`;
                    }
                    continue;
                }
                const verb = line.split(" ")[0]?.toUpperCase();
                verbs.push(verb ?? "");
                if (verb === "EHLO" || verb === "HELO") {
                    // `AUTH` offered in the clear, as a real server behind somebody who stripped its
                    // `STARTTLS` would be seen to offer it.
                    socket.write(
                        options.auth
                            ? "250-test\r\n250-AUTH PLAIN LOGIN\r\n250 8BITMIME\r\n"
                            : "250-test\r\n250 8BITMIME\r\n"
                    );
                } else if (verb === "AUTH") {
                    socket.write("235 accepted\r\n");
                } else if (verb === "STARTTLS") {
                    // Refused, as GreenMail's plain port refuses it — this server has no certificate
                    // and never claimed to. What nodemailer does with that is the point of one of the
                    // tests below.
                    socket.write("502 not implemented\r\n");
                } else if (verb === "DATA") {
                    inData = true;
                    socket.write("354 go ahead\r\n");
                } else if (verb === "QUIT") {
                    socket.write("221 bye\r\n");
                    socket.end();
                } else {
                    socket.write("250 OK\r\n");
                }
            }
        });
        socket.on("error", () => undefined);
    });
    return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            resolve({
                port: typeof address === "object" && address ? address.port : 0,
                connections: () => opened,
                delivered: () => bodies,
                verbs: () => verbs,
                close: () =>
                    new Promise<void>((done) => {
                        // A refused connection is not always one the client has finished with, and
                        // `close` waits for every one of them.
                        for (const socket of live) {
                            socket.destroy();
                        }
                        server.close(() => done());
                    })
            });
        });
    });
}

function settingsFor(port: number, smtpSecure: boolean, password?: string): MailAccountSettings {
    return readSettings(
        {
            address: "alice@example.test",
            host: "127.0.0.1",
            username: "alice",
            smtpHost: "127.0.0.1",
            smtpPort: port,
            smtpSecure
        },
        password ? { password } : {}
    );
}

const mail = { to: ["bob@example.test"], cc: [], subject: "Hello", markdown: "A line." };

describe("the SMTP port's two kinds of TLS", () => {
    describe("what an account that only gave a port means by it", () => {
        it("takes TLS from the first byte on 465, which is what that port is for", () => {
            expect(readSettings({ smtpPort: 465 }, {}).smtpSecure).toBe(true);
        });

        it("leaves it to STARTTLS on 587, and on the default", () => {
            expect(readSettings({ smtpPort: 587 }, {}).smtpSecure).toBe(false);
            expect(readSettings({}, {}).smtpSecure).toBe(false);
        });

        it("obeys an account that answered the question itself", () => {
            expect(readSettings({ smtpPort: 465, smtpSecure: false }, {}).smtpSecure).toBe(false);
            expect(readSettings({ smtpPort: 587, smtpSecure: true }, {}).smtpSecure).toBe(true);
        });
    });

    describe("a setting the server disagrees with", () => {
        let server: Awaited<ReturnType<typeof plaintextSmtp>>;
        const previous = process.env.MAIL_TLS_INSECURE;

        beforeEach(async () => {
            // The one place where there is nothing to protect, and the only way past `requireTLS`
            // against a server that offers no `STARTTLS` — the same escape hatch a local GreenMail
            // needs.
            process.env.MAIL_TLS_INSECURE = "true";
            server = await plaintextSmtp();
        });
        afterEach(async () => {
            // Assigning `undefined` to `process.env` stores the *word*, which would leave every later
            // file in this worker looking at a flag that is set to something untrue.
            if (previous === undefined) {
                delete process.env.MAIL_TLS_INSECURE;
            } else {
                process.env.MAIL_TLS_INSECURE = previous;
            }
            await server.close();
        });

        it("sends the mail anyway, the way the server actually speaks", async () => {
            const provider = new ImapMailProvider(settingsFor(server.port, true));
            const said: string[] = [];
            provider.log = (message) => said.push(message);

            const sent = await provider.send(mail);

            expect(server.delivered()).toHaveLength(1);
            expect(server.delivered()[0]).toContain("Subject: Hello");
            expect(server.delivered()[0]).toContain(sent.messageId);
            // Two connections, because the first one was a TLS handshake read as a greeting. The
            // fallback is what turns that into a delivered mail.
            expect(server.connections()).toBe(2);
            expect(said.join(" ")).toContain("STARTTLS");
        });

        it("says which way round the account has it, so the failed attempt can be retired", async () => {
            const provider = new ImapMailProvider(settingsFor(server.port, true));
            const said: string[] = [];
            provider.log = (message) => said.push(message);

            await provider.send(mail);

            expect(said.join(" ")).toContain('Switch this account\'s "Implicit TLS (port 465)" off');
        });

        it("remembers what worked, so only the first mail pays for it", async () => {
            const provider = new ImapMailProvider(settingsFor(server.port, true));
            provider.log = () => undefined;

            await provider.send(mail);
            await provider.send(mail);

            expect(server.delivered()).toHaveLength(2);
            // Two for the first mail, one for the second.
            expect(server.connections()).toBe(3);
        });

        it("will not quietly send in the clear what the account asked to encrypt", async () => {
            // Not a test server any more, so the correction is not allowed to cost the encryption the
            // account asked for: a plaintext server offering no `STARTTLS` has to be refused rather
            // than handed the mail.
            delete process.env.MAIL_TLS_INSECURE;
            const provider = new ImapMailProvider(settingsFor(server.port, true));
            provider.log = () => undefined;

            await expect(provider.send(mail)).rejects.toThrow(/STARTTLS/i);
            expect(server.delivered()).toEqual([]);
        });

        it("will not send an account's password in the clear when the server offers no STARTTLS", async () => {
            // The account asked for STARTTLS itself — the default on 587 — rather than being corrected
            // to it. Somebody on the path who strips `STARTTLS` from the greeting must get a refused
            // connection, not the password.
            delete process.env.MAIL_TLS_INSECURE;
            const guarded = await plaintextSmtp({ auth: true });
            try {
                const provider = new ImapMailProvider(settingsFor(guarded.port, false, "hunter2"));
                provider.log = () => undefined;

                await expect(provider.send(mail)).rejects.toThrow(/STARTTLS/i);
                expect(guarded.verbs()).not.toContain("AUTH");
                expect(guarded.delivered()).toEqual([]);
            } finally {
                await guarded.close();
            }
        });

        it("costs nothing at all when the account and the server agree", async () => {
            const provider = new ImapMailProvider(settingsFor(server.port, false));
            const said: string[] = [];
            provider.log = (message) => said.push(message);

            await provider.send(mail);

            expect(server.delivered()).toHaveLength(1);
            expect(server.connections()).toBe(1);
            expect(said).toEqual([]);
        });
    });
});

describe("MAIL_TLS_INSECURE", () => {
    it("is off unless it says true", () => {
        expect(tlsInsecure({})).toBe(false);
        expect(tlsInsecure({ MAIL_TLS_INSECURE: "false", NODE_ENV: "production" })).toBe(false);
        expect(tlsInsecure({ MAIL_TLS_INSECURE: "true", NODE_ENV: "development" })).toBe(true);
    });

    it("is refused in production, where there is always something to protect", () => {
        expect(() => tlsInsecure({ MAIL_TLS_INSECURE: "true", NODE_ENV: "production" })).toThrow(/production/);
    });
});

describe("the name in the From line", () => {
    let server: Awaited<ReturnType<typeof plaintextSmtp>>;
    const previous = process.env.MAIL_TLS_INSECURE;

    beforeEach(async () => {
        process.env.MAIL_TLS_INSECURE = "true";
        server = await plaintextSmtp();
    });
    afterEach(async () => {
        if (previous === undefined) {
            delete process.env.MAIL_TLS_INSECURE;
        } else {
            process.env.MAIL_TLS_INSECURE = previous;
        }
        await server.close();
    });

    function fromLine(): string {
        return (
            server
                .delivered()[0]
                ?.split("\n")
                .find((line) => line.startsWith("From:")) ?? ""
        );
    }

    function provider(name?: string): ImapMailProvider {
        const settings = settingsFor(server.port, false);
        const named = new ImapMailProvider({ ...settings, ...(name === undefined ? {} : { name }) });
        named.log = () => undefined;
        return named;
    }

    it("names the person sending when the account names nobody", async () => {
        await provider().send({ ...mail, fromName: "Niklas Krieger" });
        expect(fromLine()).toBe("From: Niklas Krieger <alice@example.test>");
    });

    it("prefers the account's own name — a shared mailbox, a team address", async () => {
        await provider("Note Support").send({ ...mail, fromName: "Niklas Krieger" });
        expect(fromLine()).toBe("From: Note Support <alice@example.test>");
    });

    it("is the bare address when nobody is named", async () => {
        await provider().send(mail);
        expect(fromLine()).toBe("From: alice@example.test");
    });

    it("cannot be made into a second header", async () => {
        await provider().send({ ...mail, fromName: "Eve\r\nBcc: everyone@example.test" });
        expect(server.delivered()[0]).not.toMatch(/^Bcc:/m);
        expect(fromLine()).toContain("<alice@example.test>");
    });
});

describe("readSettings", () => {
    it("reads the account's name, tidied to one line", () => {
        expect(readSettings({ name: "  Niklas\nKrieger " }, {}).name).toBe("Niklas Krieger");
        expect(readSettings({}, {}).name).toBe("");
    });
});
