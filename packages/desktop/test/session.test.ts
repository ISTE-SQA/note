import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import { Session } from "../src/session.js";
import { tempDir } from "./harness/tmp.js";

/**
 * The session store. The behaviour worth pinning is what it refuses to do: keep a token it cannot
 * encrypt, and carry one across a change of server.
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

const fresh = (): string => join(tempDir("note-session-"), "session.json");

/** A whole user, because a whole user is what the server answers a sign-in with. */
const user = {
    id: "01923f8e-7b4a-7c2d-9f11-2a6c5d0e4b31",
    email: "someone@note.local",
    displayName: "Someone",
    role: "member" as const,
    totpEnabled: false,
    settings: {},
    createdAt: new Date("2026-01-01T00:00:00.000Z").toISOString()
};

/**
 * A server saved before plaintext was refused (audit H1, L14). The address stays in the file — it is
 * what the first-run page explains and prefills — and nothing that asks this for a server gets it, so
 * no shell is loaded from it, no update is checked against it and no socket dials it.
 */
describe("a saved server this app would no longer accept", () => {
    function saved(address: string): Session {
        const file = fresh();
        const session = new Session(file, box(), log);
        session.setServerUrl(address);
        return new Session(file, box(), log);
    }

    it("is not handed out, and is reported as refused", () => {
        const session = saved("http://note.example.org");
        expect(session.serverUrl()).toBeUndefined();
        expect(session.refusedServerUrl()).toBe("http://note.example.org");
    });

    it("leaves https and this machine's own address alone", () => {
        expect(saved("https://note.example.org").serverUrl()).toBe("https://note.example.org");
        expect(saved("http://localhost:4242").serverUrl()).toBe("http://localhost:4242");
        expect(saved("http://127.0.0.1:8080").serverUrl()).toBe("http://127.0.0.1:8080");
        expect(saved("https://note.example.org").refusedServerUrl()).toBeUndefined();
    });
});

/** A session file written while the app carried a VPN (ADR 0048, removed 2026-10-15). */
describe("a session file from before the VPN was removed", () => {
    it("drops the VPN block, sealed password and all, and keeps everything else", () => {
        const file = fresh();
        writeFileSync(
            file,
            JSON.stringify({
                serverUrl: "https://note.example.org",
                clientId: "client-1",
                vpn: { mode: "auto", gateway: "vpn.example.org", username: "someone", password: "c2VhbGVk" }
            })
        );
        const session = new Session(file, box(), log);
        expect(session.serverUrl()).toBe("https://note.example.org");
        const written = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
        expect(written).not.toHaveProperty("vpn");
        expect(written.clientId).toBe("client-1");
    });
});

describe("the session store", () => {
    it("keeps the refresh cookie encrypted, and hands it back", () => {
        const file = fresh();
        const session = new Session(file, box(), log);
        session.setServerUrl("https://note.example.org");
        session.absorbCookies(["note_refresh=secret-value; Path=/api/auth; HttpOnly"]);

        expect(session.refreshCookie()).toBe("note_refresh=secret-value");
        // What is on disk is what the operating system's key produced, never the token itself.
        expect(readFileSync(file, "utf8")).not.toContain("secret-value");
    });

    /**
     * What a sign-in actually sets, which is three cookies and not one: the refresh token, then the
     * media cookie (ADR 0005) and the download cookie (ADR 0101), both short-lived access tokens.
     *
     * Every other test in this file hands over a single header, and that is exactly how this went
     * wrong: the loop kept whichever came last, so an installation sealed `note_download` where its
     * refresh token belonged, sent an access token to `/api/auth/refresh` on the next launch, and was
     * answered 401 — reported as being signed out every time the app was closed.
     */
    it("picks its own cookie out of the three a sign-in sets", () => {
        const session = new Session(fresh(), box(), log);
        session.setServerUrl("https://note.example.org");
        session.absorbCookies([
            "note_refresh=the-real-one; Path=/api/auth; HttpOnly; SameSite=Strict",
            "note_media=an-access-token; Path=/api/blobs; HttpOnly; SameSite=Strict",
            "note_download=an-access-token; Path=/api/desktop; HttpOnly; SameSite=Strict"
        ]);

        expect(session.refreshCookie()).toBe("note_refresh=the-real-one");
    });

    /** And nothing else can sign it out: an access token expiring is not the session ending. */
    it("is not signed out by a cookie that is not its own", () => {
        const session = new Session(fresh(), box(), log);
        session.setServerUrl("https://note.example.org");
        session.absorbCookies(["note_refresh=kept; Path=/api/auth"]);
        session.absorbCookies([
            "note_media=; Path=/api/blobs; Max-Age=0",
            "note_download=; Path=/api/desktop; Max-Age=0"
        ]);

        expect(session.refreshCookie()).toBe("note_refresh=kept");
    });

    it("survives a restart", () => {
        const file = fresh();
        const first = new Session(file, box(), log);
        first.setServerUrl("https://note.example.org");
        first.absorbCookies(["note_refresh=carried-over; Path=/api/auth"]);

        const second = new Session(file, box(), log);
        expect(second.serverUrl()).toBe("https://note.example.org");
        expect(second.refreshCookie()).toBe("note_refresh=carried-over");
    });

    it("treats an empty cookie as the server signing us out", () => {
        const session = new Session(fresh(), box(), log);
        session.setServerUrl("https://note.example.org");
        session.absorbCookies(["note_refresh=value; Path=/api/auth"]);
        session.absorbCookies(["note_refresh=; Path=/api/auth; Max-Age=0"]);

        expect(session.refreshCookie()).toBeUndefined();
    });

    /**
     * M11 (the 14 December review): the copy stayed attached after a sign-out, because nothing in the
     * main process heard of one. The server clearing the cookie — a sign-out, or a refresh it refused —
     * is the sign-out this process sees, and it forgets whose session it was so the next sign-in, even
     * as the same account, opens that account's copy again.
     */
    it("says the session ended, and forgets whose it was, when the server clears the cookie", () => {
        const session = new Session(fresh(), box(), log);
        session.setServerUrl("https://note.example.org");
        let ended = 0;
        session.onSignedOut(() => (ended += 1));
        session.absorbCookies(["note_refresh=value; Path=/api/auth"]);
        session.rememberUser(user);

        session.absorbCookies(["note_refresh=; Path=/api/auth; Max-Age=0"]);
        expect(ended).toBe(1);
        expect(session.user()).toBeUndefined();
        expect(session.provenAt()).toBeUndefined();
        // A second clearing, with nothing left to end, says nothing.
        session.absorbCookies(["note_refresh=; Path=/api/auth; Max-Age=0"]);
        expect(ended).toBe(1);

        const users: string[] = [];
        session.onUserChanged((next) => users.push(next.id));
        session.rememberUser(user);
        expect(users).toEqual([user.id]);
    });

    it("says the session ended on a sign-out", () => {
        const session = new Session(fresh(), box(), log);
        session.setServerUrl("https://note.example.org");
        session.absorbCookies(["note_refresh=value; Path=/api/auth"]);
        let ended = 0;
        session.onSignedOut(() => (ended += 1));
        session.signOut();
        expect(ended).toBe(1);
    });

    /**
     * A refresh token means something only to the server that issued it. Carrying one to a different
     * address would be an authentication attempt against a stranger with somebody else's credential.
     */
    it("drops the session when the server address changes", () => {
        const session = new Session(fresh(), box(), log);
        session.setServerUrl("https://one.example.org");
        session.absorbCookies(["note_refresh=for-one; Path=/api/auth"]);

        session.setServerUrl("https://two.example.org");
        expect(session.refreshCookie()).toBeUndefined();
        expect(session.serverUrl()).toBe("https://two.example.org");
    });

    /**
     * Writing the token in the clear instead would be a silent downgrade of the one thing this file
     * exists to protect. Signing in again next launch is the honest cost.
     */
    it("does not write a token it cannot encrypt", () => {
        const file = fresh();
        const session = new Session(file, box(false), log);
        session.setServerUrl("https://note.example.org");
        session.absorbCookies(["note_refresh=would-be-plaintext; Path=/api/auth"]);

        expect(session.refreshCookie()).toBeUndefined();
        expect(readFileSync(file, "utf8")).not.toContain("would-be-plaintext");
    });

    it("keeps the server address across a sign-out, because it is not a secret", () => {
        const session = new Session(fresh(), box(), log);
        session.setServerUrl("https://note.example.org");
        session.absorbCookies(["note_refresh=value; Path=/api/auth"]);

        session.signOut();
        expect(session.serverUrl()).toBe("https://note.example.org");
        expect(session.refreshCookie()).toBeUndefined();
    });

    /**
     * Who the session belongs to, which is what a launch with no server has to answer with. Sealed
     * like the token beside it: it is somebody's name and address, and the file is read by whatever
     * can read the file.
     */
    it("remembers the signed-in user, sealed, and hands it back after a restart", () => {
        const file = fresh();
        const session = new Session(file, box(), log);
        session.setServerUrl("https://note.example.org");
        session.rememberUser(user);

        expect(readFileSync(file, "utf8")).not.toContain("someone@note.local");
        expect(new Session(file, box(), log).user()).toEqual(user);
        expect(new Session(file, box(), log).provenAt()).toBeCloseTo(Date.now(), -4);
    });

    it("does not remember something that is not a user", () => {
        const session = new Session(fresh(), box(), log);
        session.rememberUser({ id: "nobody" });
        expect(session.user()).toBeUndefined();
    });

    it("forgets who was signed in when the session ends", () => {
        const session = new Session(fresh(), box(), log);
        session.setServerUrl("https://note.example.org");
        session.rememberUser(user);

        session.signOut();
        expect(session.user()).toBeUndefined();
        expect(session.provenAt()).toBeUndefined();
    });

    it("does not write a user it cannot encrypt", () => {
        const file = fresh();
        const session = new Session(file, box(false), log);
        session.setServerUrl("https://note.example.org");
        session.rememberUser(user);

        expect(session.user()).toBeUndefined();
        // Nor a note of when it could have: a machine that cannot hold the token cannot continue a
        // session with no server either, so there is nothing for the timestamp to qualify.
        expect(session.provenAt()).toBeUndefined();
        expect(readFileSync(file, "utf8")).not.toContain("someone@note.local");
    });
});
