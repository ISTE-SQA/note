import { RocketChatSource } from "../service/rocketchat.js";
import { readSettings } from "../service/source.js";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * How a chat account signs in (ADR 0033).
 *
 * The manifest offered "password or personal access token" long before anything sent a token: pasted
 * into the password box, a token went to `/api/v1/login` as a password and was refused. These hold
 * the fixed version — that a token goes in the field RocketChat reads tokens from, and that an
 * account configured before the choice existed still sends what it always sent.
 */

function stubLogin(): { bodies: unknown[]; fetch: typeof fetch } {
    const bodies: unknown[] = [];
    const fetcher = (async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/v1/login")) {
            bodies.push(JSON.parse(String(init?.body)));
            return new Response(
                JSON.stringify({ data: { userId: "u1", authToken: "session", me: { username: "anna" } } }),
                { status: 200 }
            );
        }
        return new Response(JSON.stringify({ update: [] }), { status: 200 });
    }) as unknown as typeof fetch;
    return { bodies, fetch: fetcher };
}

afterEach(() => {
    vi.unstubAllGlobals();
});

describe("signing in to a chat server", () => {
    it("sends a username and a password when that is the method", async () => {
        const stub = stubLogin();
        vi.stubGlobal("fetch", stub.fetch);

        const settings = readSettings(
            { url: "http://chat.test", auth: "password", username: "anna" },
            {
                password: "secret"
            }
        );
        await new RocketChatSource(settings).listRooms();
        expect(stub.bodies).toEqual([{ user: "anna", password: "secret" }]);
    });

    /**
     * `resume`, not `password`. It is the field RocketChat's own clients use to turn a token they
     * already hold into a session, and it is why the dialog does not also have to ask for a user id:
     * the login's answer carries it.
     */
    it("sends a personal access token as resume, and never asks for a user id", async () => {
        const stub = stubLogin();
        vi.stubGlobal("fetch", stub.fetch);

        const settings = readSettings({ url: "http://chat.test", auth: "token" }, { token: "pat-123" });
        await new RocketChatSource(settings).listRooms();
        expect(stub.bodies).toEqual([{ resume: "pat-123" }]);
    });

    it("says which credential is missing rather than sending half of one", async () => {
        const stub = stubLogin();
        vi.stubGlobal("fetch", stub.fetch);

        const settings = readSettings({ url: "http://chat.test", auth: "token" }, {});
        await expect(new RocketChatSource(settings).listRooms()).rejects.toThrow(/personal access token/);
        expect(stub.bodies).toEqual([]);
    });

    /**
     * Who the account is, which a token login is the only one that cannot answer from its settings —
     * nobody types a username to sign in with a token. RocketChat returns the profile alongside the
     * session, so the answer is already in hand and no second request is made for it.
     */
    it("learns the account's own handle from the login itself", async () => {
        const stub = stubLogin();
        vi.stubGlobal("fetch", stub.fetch);

        // Its own server, because a session is shared by every source for one account and outlives the
        // source that opened it — on `chat.test` this would count the login the test above already
        // paid for and see none of its own. Same reason `ratelimit.test.ts` gives each case a host.
        const settings = readSettings({ url: "http://handle.test", auth: "token" }, { token: "pat-123" });
        const source = new RocketChatSource(settings);
        expect(await source.whoami()).toBe("anna");
        // One login, and no `users.info` behind it: the session carried the answer.
        expect(stub.bodies).toHaveLength(1);
    });

    it("keeps an account configured before the choice existed on a username and password", () => {
        expect(readSettings({ url: "http://chat.test", username: "anna" }, { password: "x" }).auth).toBe("password");
    });
});
