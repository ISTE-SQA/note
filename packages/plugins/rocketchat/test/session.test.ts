import { RocketChatSource } from "../service/rocketchat.js";
import { readSettings } from "../service/source.js";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * One sign-in per account, not one per gesture.
 *
 * ADR 0069 taught every REST call to wait out a 429, and it worked: in the production log that
 * produced this file, not one refusal came from `chat.syncMessages`. All 31 came from
 * `/api/v1/login` — the one call that cannot go through `request`, because `request` begins by
 * awaiting it, and so the one call that was never behind the limiter.
 *
 * It was called that often because a `RocketChatSource` lives for a single action. The mirror builds
 * one per room it reads and every RPC action builds one and closes it in a `finally`, and the session
 * was a field on the instance, thrown away by `close`. Realtime coalesces per room, so a minute in
 * which 28 rooms each said something was 28 sources and 28 sign-ins against a budget of ten. What
 * came back was `RocketChat refused the personal access token (429)`, about a token that was fine.
 *
 * Each test gets its own server: the session outlives the source, deliberately, so accounts that
 * share an address across cases share a sign-in too.
 */

afterEach(() => {
    vi.unstubAllGlobals();
});

function server(): { logins: number; calls: string[]; fetch: typeof fetch; refuseWith?: number } {
    const state = {
        logins: 0,
        calls: [] as string[],
        refuseWith: undefined as number | undefined,
        fetch: undefined as unknown as typeof fetch
    };
    state.fetch = (async (input: string | URL) => {
        const url = String(input);
        if (url.endsWith("/api/v1/login")) {
            state.logins += 1;
            return new Response(
                JSON.stringify({ data: { userId: "u1", authToken: "session", me: { username: "anna" } } }),
                { status: 200 }
            );
        }
        state.calls.push(new URL(url).pathname);
        if (state.refuseWith) {
            const status = state.refuseWith;
            state.refuseWith = undefined;
            return new Response("{}", { status });
        }
        return new Response(JSON.stringify({ update: [], messages: [] }), { status: 200 });
    }) as unknown as typeof fetch;
    return state;
}

const account = (host: string): RocketChatSource =>
    new RocketChatSource(readSettings({ url: `http://${host}`, auth: "token" }, { token: "pat-123" }));

describe("the session an account signs in for", () => {
    it("is shared by every source for that account, however many there are", async () => {
        // The mirror's shape: a source per room, each closed the moment it is done with.
        const stub = server();
        vi.stubGlobal("fetch", stub.fetch);

        for (let room = 0; room < 5; room += 1) {
            const source = account("shared.test");
            await source.whoami();
            await source.close();
        }

        expect(stub.logins).toBe(1);
    });

    it("survives `close`, which used to throw it away", async () => {
        const stub = server();
        vi.stubGlobal("fetch", stub.fetch);

        const first = account("closing.test");
        await first.whoami();
        await first.close();
        await account("closing.test").whoami();

        expect(stub.logins).toBe(1);
    });

    it("is bought once when several sources start at the same moment", async () => {
        // Not the same as the case above: here nothing has signed in yet, so there is no session to
        // find — only a sign-in already in flight to wait on.
        const stub = server();
        vi.stubGlobal("fetch", stub.fetch);

        await Promise.all([
            account("racing.test").whoami(),
            account("racing.test").whoami(),
            account("racing.test").whoami()
        ]);

        expect(stub.logins).toBe(1);
    });

    it("is not shared between two accounts that differ only in their token", async () => {
        // A token account has no username to be told apart by. Without the credential's digest in the
        // key these two would be one account, and the second would ride on the first one's session.
        const stub = server();
        vi.stubGlobal("fetch", stub.fetch);
        const settings = (token: string) => readSettings({ url: "http://two.test", auth: "token" }, { token });

        await new RocketChatSource(settings("pat-one")).whoami();
        await new RocketChatSource(settings("pat-two")).whoami();

        expect(stub.logins).toBe(2);
    });

    it("is dropped for everybody when the server says it is no longer one", async () => {
        // What makes sharing safe. The old `close` dropped the token on every action in case it had
        // been revoked while idle; a 401 is that check, and it costs one refused call rather than a
        // sign-in per action.
        const stub = server();
        vi.stubGlobal("fetch", stub.fetch);

        await account("revoked.test").whoami();
        expect(stub.logins).toBe(1);

        stub.refuseWith = 401;
        await account("revoked.test")
            .listRooms()
            .catch(() => undefined);
        await account("revoked.test").whoami();

        expect(stub.logins).toBe(2);
    });
});

describe("signing in when the server is rate-limiting sign-ins", () => {
    it("waits for the window to reopen rather than failing, as every other call does", async () => {
        const times: number[] = [];
        const fetcher = (async (input: string | URL) => {
            const url = String(input);
            if (!url.endsWith("/api/v1/login")) {
                return new Response(JSON.stringify({ update: [] }), { status: 200 });
            }
            times.push(Date.now());
            if (times.length === 1) {
                return new Response("{}", {
                    status: 429,
                    headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Date.now() + 150) }
                });
            }
            return new Response(JSON.stringify({ data: { userId: "u1", authToken: "s", me: { username: "anna" } } }));
        }) as unknown as typeof fetch;
        vi.stubGlobal("fetch", fetcher);

        await expect(account("patient.test").whoami()).resolves.toBe("anna");

        expect(times).toHaveLength(2);
        expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(100);
    });

    it("says that is what happened, instead of blaming the credential", async () => {
        // The line this whole file is named for. `RocketChat refused the personal access token (429)`
        // is what 31 log entries said about a token that could read and write the whole time.
        const fetcher = (async () =>
            new Response("{}", {
                status: 429,
                headers: { "x-ratelimit-reset": String(Date.now() + 20) }
            })) as unknown as typeof fetch;
        vi.stubGlobal("fetch", fetcher);

        await expect(account("blaming.test").whoami()).rejects.toThrow(/rate-limiting sign-in for .* \(429\)/);
    });
});
