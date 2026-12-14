import { createServer, type Server, type Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ImapMailProvider } from "../service/imap.js";
import { readSettings } from "../service/provider.js";

/**
 * IMAP's half of the rule the SMTP side already keeps (security review 2026-12-14, L22): without TLS
 * from the first byte, the password is sent only after `STARTTLS`, and a server that does not offer
 * it — or a path that stripped it from the capability list — gets no login at all.
 */

/**
 * A plaintext IMAP server that offers no `STARTTLS` and accepts any login: what a downgrade on the
 * path looks like from the client. Every command verb is recorded, which is how a test sees whether
 * the password went out.
 */
function plaintextImap(): Promise<{ port: number; verbs: () => string[]; close: () => Promise<void> }> {
    const verbs: string[] = [];
    const live = new Set<Socket>();
    const server: Server = createServer((socket: Socket) => {
        live.add(socket);
        socket.on("close", () => live.delete(socket));
        socket.on("error", () => undefined);
        socket.write("* OK [CAPABILITY IMAP4rev1] test ready\r\n");
        let buffered = "";
        socket.on("data", (chunk) => {
            buffered += chunk.toString("utf8");
            while (buffered.includes("\r\n")) {
                const line = buffered.slice(0, buffered.indexOf("\r\n"));
                buffered = buffered.slice(buffered.indexOf("\r\n") + 2);
                const [tag = "*", verb = ""] = line.split(" ");
                verbs.push(verb.toUpperCase());
                socket.write(answer(tag, verb.toUpperCase()));
                if (verb.toUpperCase() === "LOGOUT") {
                    socket.end();
                }
            }
        });
    });
    return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            resolve({
                port: typeof address === "object" && address ? address.port : 0,
                verbs: () => verbs,
                close: () =>
                    new Promise<void>((done) => {
                        for (const socket of live) {
                            socket.destroy();
                        }
                        server.close(() => done());
                    })
            });
        });
    });
}

/** The server's reply to one command: a capability list without `STARTTLS`, and `OK` to everything else. */
function answer(tag: string, verb: string): string {
    if (verb === "CAPABILITY") {
        return `* CAPABILITY IMAP4rev1\r\n${tag} OK done\r\n`;
    }
    if (verb === "LOGOUT") {
        return `* BYE bye\r\n${tag} OK done\r\n`;
    }
    return `${tag} OK done\r\n`;
}

describe("IMAP without TLS from the first byte", () => {
    let server: Awaited<ReturnType<typeof plaintextImap>>;
    const previous = process.env.MAIL_TLS_INSECURE;

    beforeEach(async () => {
        server = await plaintextImap();
    });
    afterEach(async () => {
        if (previous === undefined) {
            delete process.env.MAIL_TLS_INSECURE;
        } else {
            process.env.MAIL_TLS_INSECURE = previous;
        }
        await server.close();
    });

    function provider(): ImapMailProvider {
        return new ImapMailProvider(
            readSettings(
                { host: "127.0.0.1", port: server.port, secure: false, username: "alice" },
                { password: "hunter2" }
            )
        );
    }

    it("will not log in when the server offers no STARTTLS", async () => {
        delete process.env.MAIL_TLS_INSECURE;
        const imap = provider();
        try {
            await expect(imap.listFolders()).rejects.toThrow(/STARTTLS/i);
        } finally {
            await imap.close().catch(() => undefined);
        }
        expect(server.verbs()).not.toContain("LOGIN");
        expect(server.verbs()).not.toContain("AUTHENTICATE");
    });

    it("logs in over plaintext only under MAIL_TLS_INSECURE, as a local test server needs", async () => {
        process.env.MAIL_TLS_INSECURE = "true";
        const imap = provider();
        try {
            await imap.listFolders();
        } finally {
            await imap.close().catch(() => undefined);
        }
        expect(server.verbs()).toContain("LOGIN");
    });
});
