import { refreshCookieName } from "@note/protocol";
import { createServer, type Server } from "node:http";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLogger } from "../src/logger.js";
import { LocalOrigin, launchHeader, type RunningOrigin } from "../src/origin.js";
import { copyFirstHeader, fromCopyHeader, offlineHeader } from "../src/origin/headers.js";
import { Session } from "../src/session.js";
import { ShellSource } from "../src/shell-source.js";
import { Sealer, loadKey } from "../src/store/crypto.js";
import { LocalStore } from "../src/store/store.js";
import { tempDir } from "./harness/tmp.js";

/**
 * Reading with no server (ADR 0041).
 *
 * The claim being tested is the one the whole offline design rests on: the shell asks for exactly
 * what it always asks for, and when the network is gone the app answers out of what it kept. Nothing
 * in the client knows, which is why none of this needs a browser to check.
 */

const log = createLogger({ level: "error", console: false });
const box = {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(`enc:${plain}`, "utf8"),
    decryptString: (encrypted: Buffer) => {
        const value = encrypted.toString("utf8");
        if (!value.startsWith("enc:")) {
            throw new Error("not ours");
        }
        return value.slice(4);
    }
};

let upstream: Server | undefined;
let upstreamUrl: string;
let origin: LocalOrigin;
let running: RunningOrigin;
let session: Session;
let store: LocalStore;
let dir: string;
/** Flipped to make the server unreachable without changing anything the client does. */
let answering = true;
/** Every path the server was asked for, so a test can say the copy answered without it. */
let asked: string[] = [];
/** Set to make a refresh hang: a network that neither answers nor refuses, like a captive portal. */
let hangRefresh = false;
/** What the server says for a path instead of echoing it, so a test can move an answer. */
let answers = new Map<string, unknown>();

/** Whoever the server says is signed in. A whole `User`, because that is what the shell is given. */
const signedInUser = {
    id: "01923f8e-7b4a-7c2d-9f11-2a6c5d0e4b31",
    email: "someone@note.local",
    displayName: "Someone",
    role: "member",
    totpEnabled: false,
    settings: {},
    createdAt: new Date("2026-01-01T00:00:00.000Z").toISOString()
};

async function startUpstream(): Promise<void> {
    upstream = createServer((request, response) => {
        asked.push(request.url ?? "");
        if (!answering) {
            request.socket.destroy();
            return;
        }
        if (request.url === "/api/auth/refresh") {
            if (hangRefresh) {
                return;
            }
            response.writeHead(200, {
                "content-type": "application/json",
                // All three, in the order a real sign-in sets them: the session store keeps its own.
                "set-cookie": [
                    `${refreshCookieName}=r1; Path=/api/auth; HttpOnly`,
                    "note_media=m1; Path=/api/blobs",
                    "note_download=d1; Path=/api/desktop"
                ]
            });
            response.end(JSON.stringify({ accessToken: "real-token", expiresIn: 900, user: signedInUser }));
            return;
        }
        if (request.url === "/api/auth/logout") {
            // What the platform answers a sign-out with: the refresh cookie, cleared.
            response.writeHead(204, { "set-cookie": [`${refreshCookieName}=; Path=/api/auth; Max-Age=0`] });
            response.end();
            return;
        }
        if (request.url === "/api/containers/roots") {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify([{ id: "root", title: "Home" }]));
            return;
        }
        if (answers.has(request.url ?? "")) {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify(answers.get(request.url ?? "")));
            return;
        }
        if (request.url?.startsWith("/api/plugins/note.document/assets/index-abc123def.js")) {
            response.writeHead(200, { "content-type": "text/javascript" });
            response.end("export const version = 1;");
            return;
        }
        if (request.url?.startsWith("/api/blobs/drawing/content")) {
            // A file the platform serves inline *and* that can carry code, which is the pair the
            // policy below exists for: an SVG is how avatars and diagrams are drawn, an `<img>` never
            // executes one, and a navigation to the same bytes does.
            response.writeHead(200, {
                "content-type": "image/svg+xml",
                "content-security-policy": "sandbox; default-src 'none'",
                "x-content-type-options": "nosniff"
            });
            response.end('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
            return;
        }
        // Something far too large for the copy to hold, declared and never sent: what is being
        // checked is that nothing downloads it, so sending 64 MB in a test would be the bug.
        if (request.url === "/api/blobs/huge/content") {
            response.writeHead(200, { "content-type": "video/mp4", "content-length": String(200 * 1024 * 1024) });
            response.flushHeaders();
            // Dropped rather than left hanging: the client cancels the moment it reads the length,
            // and a socket nobody closes makes the server outlive the test.
            setTimeout(() => response.destroy(), 50);
            return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ path: request.url }));
    });
    await new Promise<void>((resolve) => upstream!.listen(0, "127.0.0.1", resolve));
    const address = upstream!.address();
    upstreamUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
}

beforeEach(async () => {
    answering = true;
    asked = [];
    hangRefresh = false;
    answers = new Map();
    await startUpstream();
    dir = tempDir("note-offline-");
    mkdirSync(join(dir, "bundled"), { recursive: true });
    writeFileSync(join(dir, "bundled", "index.html"), "<!doctype html><title>bundled</title>");

    session = new Session(join(dir, "session.json"), box, log);
    session.setServerUrl(upstreamUrl);
    const sealer = loadKey(box, session.storeKey(), (value) => session.rememberStoreKey(value))!;
    store = new LocalStore(join(dir, "store.sqlite"), sealer, log);
    const shell = new ShellSource({ bundled: join(dir, "bundled"), cacheRoot: join(dir, "cache"), session, log });
    origin = new LocalOrigin({ session, shell, log, store });
    running = await origin.start();
});

afterEach(async () => {
    await origin?.stop();
    store?.close();
    upstream?.closeAllConnections();
    await new Promise<void>((resolve) => (upstream ? upstream.close(() => resolve()) : resolve()));
});

const ask = (path: string, init: RequestInit = {}): Promise<Response> =>
    fetch(`http://127.0.0.1:${running.port}${path}`, {
        ...init,
        headers: { ...(init.headers ?? {}), [launchHeader]: running.secret }
    });

/** Everything a disconnection is, from the shell's point of view: the server stops answering. */
function disconnect(): void {
    answering = false;
}

describe("reading with no server", () => {
    it("answers from what it kept, and says that is what it did", async () => {
        const online = await ask("/api/containers/roots");
        expect(online.status).toBe(200);
        expect(online.headers.get(offlineHeader)).toBeNull();

        disconnect();
        const offline = await ask("/api/containers/roots");
        expect(offline.status).toBe(200);
        expect(await offline.json()).toEqual([{ id: "root", title: "Home" }]);
        expect(offline.headers.get(offlineHeader)).toBe("1");
        expect(offline.headers.get("x-note-fetched-at")).toBeTruthy();
    });

    /**
     * The honest failure. A cache can only answer what it has seen, and a request for something it
     * has never seen has to fail rather than hang or invent — 503 with a code the shell can show.
     */
    it("says so plainly for something it has never seen", async () => {
        disconnect();
        const answer = await ask("/api/containers/never-opened");
        expect(answer.status).toBe(503);
        expect(await answer.json()).toMatchObject({ code: "offline" });
    });

    it("keeps nothing at all when the setting says nothing", async () => {
        session.setPolicy({ mode: "nothing" });
        await ask("/api/containers/roots");

        disconnect();
        expect((await ask("/api/containers/roots")).status).toBe(503);
    });

    /**
     * A session is the one thing a copy must not outlive. Answering a refresh from a cache would be
     * this machine deciding, on its own, that somebody is still signed in.
     */
    it("never keeps anything from the session routes", async () => {
        await ask("/api/auth/refresh", { method: "GET" });
        disconnect();
        expect((await ask("/api/auth/refresh", { method: "GET" })).status).toBe(503);
    });

    it("keeps no answer to a write, because a write is not an answer", async () => {
        await ask("/api/containers", { method: "POST", body: "{}" });
        disconnect();
        expect((await ask("/api/containers", { method: "POST", body: "{}" })).status).toBe(503);
    });

    /**
     * A content-hashed plugin bundle cannot describe two different files, so once it is here it is
     * the answer — with or without a network. This is the rule the browser's service worker already
     * follows, and the reason Hylimo is not re-fetched on every launch.
     */
    it("serves a content-hashed plugin asset from the copy even while online", async () => {
        const path = "/api/plugins/note.document/assets/index-abc123def.js";
        expect((await ask(path)).status).toBe(200);

        disconnect();
        const offline = await ask(path);
        expect(offline.status).toBe(200);
        expect(await offline.text()).toContain("export const version");
    });
});

describe("turning the copy off and on again", () => {
    /**
     * **The watermarks go with the contents**, which is what makes switching back to "Everything" a
     * *full* copy rather than a no-op.
     *
     * Both live in `meta` (see `store/watermarks.ts`), and both are claims about what the copy holds.
     * Left behind after a `clear()` they would tell the next push it had already delivered everything
     * — so the server would announce no listings, the file queue would stay empty, and somebody who
     * had just asked for everything again would watch nothing happen.
     */
    it("drops the watermarks when the setting says nothing", async () => {
        await ask("/api/containers/roots");
        store.setMeta("push.watermark", "4242");
        expect(store.meta("push.watermark")).toBe("4242");
        expect(store.size().rows).toBeGreaterThan(0);

        store.enforce({ mode: "nothing" });

        expect(store.meta("push.watermark")).toBeUndefined();
        expect(store.size().rows).toBe(0);
    });
});

describe("what the copy costs", () => {
    it("drops the least recently used until it fits", async () => {
        for (const id of ["a", "b", "c"]) {
            await ask(`/api/containers/${id}`);
        }
        // Touch the first one, so it is not the oldest by *use* even though it is by write.
        await ask("/api/containers/a");
        const before = store.size();
        // Three paths: asking for `a` again is the same row, touched.
        expect(before.rows).toBe(3);

        store.enforce({ mode: "recent", limitBytes: Math.floor(before.bytes / 2) });

        disconnect();
        expect((await ask("/api/containers/a")).status).toBe(200);
        expect((await ask("/api/containers/b")).status).toBe(503);
    });

    it("evicts by use even when the clock does not move", async () => {
        // The real race, made certain: three responses served inside one millisecond is ordinary, and
        // a store that orders eviction by the wall clock cannot tell them apart when it happens. With
        // the clock stopped it happens every time.
        const frozen = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
        try {
            for (const id of ["a", "b", "c"]) {
                await ask(`/api/containers/${id}`);
            }
            await ask("/api/containers/a");
            const before = store.size();

            store.enforce({ mode: "recent", limitBytes: Math.floor(before.bytes / 2) });
        } finally {
            frozen.mockRestore();
        }

        disconnect();
        expect((await ask("/api/containers/a")).status).toBe(200);
        expect((await ask("/api/containers/b")).status).toBe(503);
    });

    it("throws the whole copy away when the setting becomes nothing", async () => {
        await ask("/api/containers/roots");
        expect(store.size().rows).toBeGreaterThan(0);

        store.enforce({ mode: "nothing" });
        expect(store.size().rows).toBe(0);
    });

    it("evicts nothing at all when the setting is everything", async () => {
        await ask("/api/containers/roots");
        const before = store.size();

        store.enforce({ mode: "all" });
        expect(store.size().rows).toBe(before.rows);
    });
});

describe("the copy at rest", () => {
    it("is sealed, so the file does not hand a reader the contents", async () => {
        await ask("/api/containers/roots");
        // The database *and* its write-ahead log: in WAL mode a fresh row is in the second one, so
        // reading only the first would be a test that passes because it looked in the wrong place.
        const raw = Buffer.concat(
            ["store.sqlite", "store.sqlite-wal"].map((name) => {
                try {
                    return readFileSync(join(dir, name));
                } catch {
                    return Buffer.alloc(0);
                }
            })
        );
        expect(raw.includes(Buffer.from("Home"))).toBe(false);
        // The path is in the clear on purpose — eviction and the size limit are answerable without a
        // key, which is what makes the store a database rather than an opaque lump.
        expect(raw.includes(Buffer.from("/api/containers/roots"))).toBe(true);
    });

    it("treats a value it cannot open as data this machine no longer has", () => {
        const other = new Sealer(Buffer.alloc(32, 7));
        const stranger = new LocalStore(join(dir, "store.sqlite"), other, log);
        stranger.put("/api/containers/roots", {
            status: 200,
            contentType: "application/json",
            body: Buffer.from("[]")
        });
        stranger.close();

        expect(store.get("/api/containers/roots")).toBeUndefined();
    });
});

/**
 * The door the "Everything" walk goes through (ADR 0103).
 *
 * It is a method on the origin rather than a `fetch` in `Backfill` because the store is keyed by
 * `pathname + search`: a copy fetched under a URL a client would never send is a row nothing will
 * ever read.
 */
describe("warming a path for the walk", () => {
    /** The walk carries the window's bearer, which the origin remembers off a proxied request. */
    async function signIn(): Promise<void> {
        await ask("/api/containers/roots", { headers: { authorization: "Bearer test-token" } });
    }

    it("fetches and keeps a path the window has never asked for", async () => {
        await signIn();

        const answer = await origin.warm("/api/containers/deep/children?limit=200");

        expect(answer?.status).toBe(200);
        expect(origin.held("/api/containers/deep/children?limit=200")?.body.toString()).toContain("deep");

        /*
         * Kept under the URL it was fetched with, and nothing clever done to the key.
         *
         * This used to assert the opposite — that `limit` was stripped, so that a level stored by the
         * walk at 200 was readable by the callers that ask for 500. That was a workaround for the
         * store being keyed by URL at all, and it only ever covered `limit`: the same level asked for
         * in a different order, or with a title filter, stayed a miss. Container reads come out of
         * rows now (`store/model.ts`), which answers all three, so the key is the URL again.
         */
        expect(store.get("/api/containers/deep/children?limit=200")).toBeDefined();
        expect(store.get("/api/containers/deep/children")).toBeUndefined();
    });

    it("stands down when the window has not authenticated yet", async () => {
        expect(await origin.warm("/api/containers/roots")).toBeUndefined();
    });

    /**
     * The ceiling, applied before the bytes are in memory.
     *
     * On the request path a body too big to keep is streamed to the window anyway, so finding out
     * afterwards costs nothing. Here nobody is waiting for it: `arrayBuffer()` on a two-gigabyte
     * video would pull the whole thing into the main process in order to throw it away.
     */
    it("does not download a body it could never keep", async () => {
        await signIn();

        const answer = await origin.warm("/api/blobs/huge/content");

        expect(answer?.status).toBe(200);
        expect(answer?.body.length).toBe(0);
        expect(store.get("/api/blobs/huge/content")).toBeUndefined();
    });
});

/**
 * Staying signed in with no server (ADR 0002, ADR 0045).
 *
 * The shell trades a cookie it cannot see for a session on every cold load. With no server that
 * exchange fails, and a browser is right to call that being signed out — but this is not a browser:
 * the refresh token is in the keyring and the work is in the local copy, so the sign-in form that
 * used to appear was standing in front of both, asking for the one thing that needs the server.
 */
describe("the session with no server", () => {
    it("continues it, and says the answer is this machine's", async () => {
        expect((await ask("/api/auth/refresh", { method: "POST" })).status).toBe(200);

        disconnect();
        const offline = await ask("/api/auth/refresh", { method: "POST" });
        expect(offline.status).toBe(200);
        expect(offline.headers.get(offlineHeader)).toBe("1");
        const answer = (await offline.json()) as { accessToken: string; user: { id: string } };
        expect(answer.user.id).toBe(signedInUser.id);
        // Not a credential, and marked so that nothing in this process sends it anywhere.
        expect(answer.accessToken.startsWith("note-offline.")).toBe(true);
    });

    /**
     * An invented token must never become the one the updater, the socket and the backfill speak
     * upstream with — they would be authenticating with a string this process made up.
     */
    it("never adopts the token it invented as a bearer", async () => {
        await ask("/api/containers/roots", { headers: { authorization: "Bearer real-token" } });
        await ask("/api/auth/refresh", { method: "POST" });
        disconnect();
        const offline = (await (await ask("/api/auth/refresh", { method: "POST" })).json()) as {
            accessToken: string;
        };

        await ask("/api/containers/roots", { headers: { authorization: `Bearer ${offline.accessToken}` } });
        expect(origin.lastBearer()).toBe("real-token");
    });

    it("has nothing to continue on a machine that has never signed in", async () => {
        disconnect();
        const answer = await ask("/api/auth/refresh", { method: "POST" });
        expect(answer.status).toBe(401);
        expect(await answer.json()).toMatchObject({ code: "offline" });
    });

    /**
     * The end of the grace period. Fourteen days is inside the server's own refresh-token lifetime,
     * so the app stops vouching for a session before the credential it holds has expired anyway.
     */
    it("stops continuing one it has not proven for a fortnight", async () => {
        await ask("/api/auth/refresh", { method: "POST" });
        disconnect();

        const later = Date.now() + 15 * 24 * 60 * 60 * 1000;
        const clock = vi.spyOn(Date, "now").mockReturnValue(later);
        try {
            expect((await ask("/api/auth/refresh", { method: "POST" })).status).toBe(401);
        } finally {
            clock.mockRestore();
        }
    });
});

/**
 * **A file's bytes carry the same refusal whoever is answering for them** (M2, the 2026-09-08
 * protocol review).
 *
 * `GET /api/blobs/:id/content` sends `content-security-policy: sandbox; default-src 'none'` and
 * `x-content-type-options: nosniff` on every response, and `blobs/service.ts` says what they hold
 * up: the inline allowlist keeps `image/svg+xml` on it because an SVG is how avatars and diagrams
 * are drawn, and `sandbox` is the whole of what stands between a *navigation* to one and script
 * running on the origin.
 *
 * The copy kept a status, a content type and bytes, and replayed exactly those — on the origin that
 * has the preload's bridge on it, carrying a `SameSite=Strict` launch cookie. It went unnoticed
 * while a rate-limited HTTP walk filled a bounded store; ADR 0103 made it every file the account can
 * read, every attachment the mail mirror ever fetched from a stranger included.
 */
describe("the policy on a file this machine kept", () => {
    const drawing = "/api/blobs/drawing/content?containerId=c1";

    it("is put back on the way out, because there were no headers to keep", async () => {
        const online = await ask(drawing);
        expect(online.status).toBe(200);
        expect(online.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");

        disconnect();
        // Something has to *find out* the server has gone, and since ADR 0002 it is never a blob: the
        // bytes behind an id cannot change, so they are answered off the disk without the network
        // being touched. Until another request fails, this proxy has no evidence and says "early".
        expect((await ask(drawing)).headers.get(fromCopyHeader)).toBe("1");
        await ask("/api/containers/roots");

        const offline = await ask(drawing);
        expect(offline.status).toBe(200);
        expect(offline.headers.get(offlineHeader)).toBe("1");
        // The type is the server's own answer, kept: `openContent` decides what a browser may be
        // trusted to render, and this side must not widen it.
        expect(offline.headers.get("content-type")).toBe("image/svg+xml");
        expect(offline.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
        expect(offline.headers.get("x-content-type-options")).toBe("nosniff");
    });

    it("is not put on a plugin's module, which is there to run", async () => {
        // The scope of the rule, and the reason it is a rule about the blob routes rather than about
        // everything the copy answers: a plugin bundle under `sandbox` is a shell that cannot start.
        const asset = "/api/plugins/note.document/assets/index-abc123def.js";
        await ask(asset);

        disconnect();
        const offline = await ask(asset);
        expect(offline.status).toBe(200);
        expect(offline.headers.get("content-security-policy")).toBeNull();
    });
});

/**
 * Letting the window in on the session this machine remembers, ahead of the server (ADR 0002).
 *
 * The router will not render a route until the refresh answers, so a slow one is a blank window in
 * front of a complete copy. Answered from here the app is up at once and behaves **exactly as it does
 * offline** — including the part that makes that safe: the token it is given never leaves this
 * machine, so nothing the copy cannot answer is put to a server that would refuse it.
 */
describe("the session, asked of this machine first", () => {
    const early = (path: string, init: RequestInit = {}): Promise<Response> =>
        ask(path, { ...init, headers: { ...(init.headers ?? {}), [copyFirstHeader]: "1" } });

    /** What a launch does: one real refresh, so this machine has a session to remember. */
    async function signedInOnce(): Promise<void> {
        expect((await ask("/api/auth/refresh", { method: "POST" })).status).toBe(200);
        asked = [];
    }

    it("hands the window the remembered session without asking the server", async () => {
        await signedInOnce();

        const answer = await early("/api/auth/refresh", { method: "POST" });
        expect(answer.status).toBe(200);
        // Offline, deliberately: this *is* the offline session, and the shell should say so until the
        // real one lands.
        expect(answer.headers.get(offlineHeader)).toBe("1");
        const session = (await answer.json()) as { accessToken: string; user: { id: string } };
        expect(session.user.id).toBe(signedInUser.id);
        expect(session.accessToken.startsWith("note-offline.")).toBe(true);
        expect(asked).toEqual([]);
    });

    /**
     * A reload while the last refresh is stuck on a network that neither answers nor refuses. The
     * real refreshes queue, one at a time, because rotation demands it; this one presents no cookie,
     * and waiting behind a stuck one was a blank window for as long as that took to time out.
     */
    it("does not wait behind a refresh that is stuck on the network", async () => {
        await signedInOnce();
        hangRefresh = true;
        const stuck = ask("/api/auth/refresh", { method: "POST" }).catch(() => undefined);
        await vi.waitFor(() => expect(asked).toEqual(["/api/auth/refresh"]));

        const started = Date.now();
        const answer = await early("/api/auth/refresh", { method: "POST" });
        expect(answer.status).toBe(200);
        expect(((await answer.json()) as { accessToken: string }).accessToken.startsWith("note-offline.")).toBe(true);
        expect(Date.now() - started).toBeLessThan(1000);
        expect(asked).toEqual(["/api/auth/refresh"]);
        upstream?.closeAllConnections();
        await stuck;
    });

    it("still goes to the server for the refresh the shell asks behind it", async () => {
        await signedInOnce();

        const answer = await ask("/api/auth/refresh", { method: "POST" });
        expect(((await answer.json()) as { accessToken: string }).accessToken).toBe("real-token");
        expect(asked).toEqual(["/api/auth/refresh"]);
    });

    it("falls through to the server when there is no session to let anybody in on", async () => {
        const answer = await early("/api/auth/refresh", { method: "POST" });
        expect(answer.status).toBe(200);
        expect(((await answer.json()) as { accessToken: string }).accessToken).toBe("real-token");
        expect(asked).toEqual(["/api/auth/refresh"]);
    });

    /**
     * The half that makes the rest safe. A token this process invented is not one the server would
     * accept: forwarded, it is a 401, a refresh, a second 401 and the sign-in page — a launch that
     * painted quickly signing the user out for it.
     */
    it("never sends a token it invented upstream, and answers out of the copy instead", async () => {
        await signedInOnce();
        expect((await ask("/api/containers/roots")).status).toBe(200);
        const session = (await (await early("/api/auth/refresh", { method: "POST" })).json()) as {
            accessToken: string;
        };
        asked = [];

        const answer = await ask("/api/containers/roots", {
            headers: { authorization: `Bearer ${session.accessToken}` }
        });
        expect(answer.status).toBe(200);
        expect(answer.headers.get(offlineHeader)).toBe("1");
        expect(asked).toEqual([]);
    });

    it("refuses what the copy cannot answer, rather than asking with an invented token", async () => {
        await signedInOnce();
        const session = (await (await early("/api/auth/refresh", { method: "POST" })).json()) as {
            accessToken: string;
        };
        asked = [];

        const answer = await ask("/api/containers/never-fetched", {
            headers: { authorization: `Bearer ${session.accessToken}` }
        });
        expect(answer.status).toBe(503);
        expect(await answer.json()).toMatchObject({ code: "offline" });
        expect(asked).toEqual([]);
    });
});

/**
 * Only an offline token this process minted, for a session it still holds (M11, the 14 December
 * review). The prefix alone used to be enough: `Bearer note-offline.x` read the copy and queued writes
 * as the account, after a sign-out included.
 */
describe("an offline token", () => {
    /** One the origin minted: a real sign-in, then the remembered session asked for copy-first. */
    async function minted(): Promise<string> {
        expect((await ask("/api/auth/refresh", { method: "POST" })).status).toBe(200);
        const answer = await ask("/api/auth/refresh", { method: "POST", headers: { [copyFirstHeader]: "1" } });
        return ((await answer.json()) as { accessToken: string }).accessToken;
    }
    const withToken = (token: string, init: RequestInit = {}): Promise<Response> =>
        ask("/api/containers/roots", { ...init, headers: { authorization: `Bearer ${token}` } });

    it("is refused when this process did not mint it", async () => {
        const token = await minted();
        expect((await ask("/api/containers/roots")).status).toBe(200);
        asked = [];

        expect((await withToken(token)).status).toBe(200);
        for (const forged of ["note-offline.x", `${token.slice(0, -2)}AA`, `note-offline.${"A".repeat(43)}`]) {
            const answer = await withToken(forged);
            expect(answer.status).toBe(401);
            expect(answer.headers.get(offlineHeader)).toBeNull();
        }
        // Refused here, not forwarded: an invented token still never leaves this machine.
        expect(asked).toEqual([]);
    });

    it("is refused, reads and writes, once the session has ended", async () => {
        const token = await minted();
        expect((await ask("/api/containers/roots")).status).toBe(200);
        expect((await withToken(token)).status).toBe(200);

        expect((await ask("/api/auth/logout", { method: "POST" })).status).toBe(204);
        expect(session.refreshCookie()).toBeUndefined();
        expect((await withToken(token)).status).toBe(401);
        const write = await ask("/api/containers", {
            method: "POST",
            body: "{}",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }
        });
        expect(write.status).toBe(401);
        // And no new one is minted for a session nobody holds.
        disconnect();
        expect((await ask("/api/auth/refresh", { method: "POST" })).status).toBe(401);
    });

    it("is not valid again when somebody signs back in", async () => {
        const token = await minted();
        expect((await ask("/api/auth/logout", { method: "POST" })).status).toBe(204);
        // A sign-in sets a new cookie; a token minted for the session before it stays dead.
        expect((await ask("/api/auth/refresh", { method: "POST" })).status).toBe(200);
        expect(session.signedIn()).toBe(true);
        expect((await withToken(token)).status).toBe(401);
    });

    /** ADR 0042 and 0175: a launch with no network and a remembered session still reads its copy. */
    it("still lets a launch with no network in on the session it remembers", async () => {
        expect((await ask("/api/auth/refresh", { method: "POST" })).status).toBe(200);
        expect((await ask("/api/containers/roots")).status).toBe(200);
        disconnect();
        const answer = await ask("/api/auth/refresh", { method: "POST" });
        expect(answer.status).toBe(200);
        const token = ((await answer.json()) as { accessToken: string }).accessToken;
        const read = await withToken(token);
        expect(read.status).toBe(200);
        expect(await read.json()).toEqual([{ id: "root", title: "Home" }]);
    });
});

/**
 * The launch reads, answered out of the store while the server is there (ADR 0002).
 *
 * Between them these are the difference between a window that is drawn and a window that is chrome
 * around a skeleton: no pane can mount without the plugin registry, and the pane area is a
 * placeholder until the saved workspaces land. Every one of them has a URL that *is* the question, so
 * what the last online launch stored under it answers the same question this launch is asking.
 */
describe("a launch read asked for copy-first while connected", () => {
    const early = (path: string): Promise<Response> => ask(path, { headers: { [copyFirstHeader]: "1" } });

    it("answers the plugin registry and the workspaces without asking the server", async () => {
        for (const path of ["/api/plugins/runtime", "/api/view-groups"]) {
            expect((await ask(path)).status).toBe(200);
        }
        asked = [];

        for (const path of ["/api/plugins/runtime", "/api/view-groups"]) {
            const answer = await early(path);
            expect(answer.status).toBe(200);
            expect(answer.headers.get(fromCopyHeader)).toBe("1");
            // Early, not offline: the server is there and is about to be asked again.
            expect(answer.headers.get(offlineHeader)).toBeNull();
            expect(await answer.json()).toEqual({ path });
        }
        expect(asked).toEqual([]);
    });

    /**
     * The session this copy belongs to, as the window carries it once the server has issued one. See
     * `carriesThisSession` (origin/held-session.ts). Not a token this process invented: those never leave the
     * machine whatever they ask for, so they could not show what is answered here and what is not.
     */
    async function signedIn(): Promise<(path: string) => Promise<Response>> {
        expect((await ask("/api/auth/refresh", { method: "POST" })).status).toBe(200);
        const claims = { sub: signedInUser.id, exp: Math.floor(Date.now() / 1000) + 600 };
        const token = `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
        return (path) => ask(path, { headers: { authorization: `Bearer ${token}` } });
    }

    /**
     * **Asked once** (ADR 0135). The gateway keeps these level — a check on every connection, and a
     * refresh before any frame that says one moved reaches a window — so the copy's answer is the
     * answer, and the shell no longer asks again behind it.
     */
    it("answers every launch read from the copy without the header, and that is the answer", async () => {
        const mine = await signedIn();
        const reads = ["/api/plugins/runtime", "/api/container-types", "/api/view-groups", "/api/containers/shares"];
        for (const path of reads) {
            expect((await ask(path)).status).toBe(200);
        }
        asked = [];

        for (const path of reads) {
            const answer = await mine(path);
            expect(answer.status).toBe(200);
            expect(answer.headers.get(fromCopyHeader)).toBeNull();
            expect(answer.headers.get(offlineHeader)).toBeNull();
            expect(await answer.json()).toEqual({ path });
        }
        expect(asked).toEqual([]);
    });

    it("goes to the server for a launch read carrying somebody else's session", async () => {
        expect((await ask("/api/plugins/runtime")).status).toBe(200);
        asked = [];

        const answer = await ask("/api/plugins/runtime");
        expect(answer.headers.get(fromCopyHeader)).toBeNull();
        expect(asked).toEqual(["/api/plugins/runtime"]);
    });

    it("does not take a question with a query for the launch read it shares a route with", async () => {
        const mine = await signedIn();
        expect((await ask("/api/container-types")).status).toBe(200);
        expect((await ask("/api/container-types?parentType=folder")).status).toBe(200);
        asked = [];

        await mine("/api/container-types");
        expect(asked).toEqual([]);
        await mine("/api/container-types?parentType=folder");
        expect(asked).toEqual(["/api/container-types?parentType=folder"]);
    });

    /** What the gateway calls on every connection, and before passing on a frame that names one. */
    it("refreshes a launch read into the copy, and says whether it moved", async () => {
        const mine = await signedIn();
        // A bearer to ask with, which is what a forwarded window request leaves behind.
        await ask("/api/containers/roots", { headers: { authorization: "Bearer test-token" } });
        answers.set("/api/view-groups", [{ id: "g1", name: "Work" }]);
        expect(await origin.refreshLaunchRead("viewGroups")).toBe(true);
        expect(await origin.refreshLaunchRead("viewGroups")).toBe(false);

        answers.set("/api/view-groups", [
            { id: "g1", name: "Work" },
            { id: "g2", name: "Home" }
        ]);
        expect(await origin.refreshLaunchRead("viewGroups")).toBe(true);
        asked = [];
        expect(await (await mine("/api/view-groups")).json()).toEqual([
            { id: "g1", name: "Work" },
            { id: "g2", name: "Home" }
        ]);
        expect(asked).toEqual([]);
    });

    it("keeps what it holds when the refresh cannot reach the server", async () => {
        const mine = await signedIn();
        await ask("/api/containers/roots", { headers: { authorization: "Bearer test-token" } });
        answers.set("/api/view-groups", [{ id: "g1", name: "Work" }]);
        await origin.refreshLaunchRead("viewGroups");
        disconnect();

        expect(await origin.refreshLaunchRead("viewGroups")).toBe(false);
        expect(await (await mine("/api/view-groups")).json()).toEqual([{ id: "g1", name: "Work" }]);
    });

    it("falls through to the server for a launch read it has never stored", async () => {
        const answer = await early("/api/view-groups");
        expect(answer.headers.get(fromCopyHeader)).toBeNull();
        expect(asked).toEqual(["/api/view-groups"]);
    });

    it("is not offered for a route whose URL is not the whole question", async () => {
        expect((await ask("/api/search?q=a")).status).toBe(200);
        asked = [];

        const answer = await early("/api/search?q=a");
        expect(answer.headers.get(fromCopyHeader)).toBeNull();
        expect(asked).toEqual(["/api/search?q=a"]);
    });

    /**
     * A blob's bytes are content-addressed, so they are answered from the store whether or not there
     * is a server and whether or not anything asked for that — an `<img src>` cannot send a header.
     */
    /**
     * **A video seeks by asking for a part of the file**, and the copy answered every file whole.
     *
     * A file attached on this machine is here before it is on the server, and every file is here
     * offline, so for a video those are the copy's answers and nobody else's. Whole, with a 200, a
     * player can play from the start and cannot jump anywhere it has not already been sent.
     */
    it("answers the part of a kept file a player asks for, connected or not", async () => {
        const clip = "/api/blobs/clip/content?containerId=c1";
        const bytes = Buffer.from(Array.from({ length: 256 }, (_, index) => index));
        store.put(clip, { status: 200, contentType: "video/webm", body: bytes });

        const seek = await ask(clip, { headers: { range: "bytes=200-209" } });
        expect(seek.status).toBe(206);
        expect(seek.headers.get("content-range")).toBe("bytes 200-209/256");
        expect(seek.headers.get("accept-ranges")).toBe("bytes");
        expect(seek.headers.get("content-type")).toBe("video/webm");
        expect([...new Uint8Array(await seek.arrayBuffer())]).toEqual([
            200, 201, 202, 203, 204, 205, 206, 207, 208, 209
        ]);
        expect(asked).toEqual([]);

        disconnect();
        await ask("/api/containers/roots");
        const offline = await ask(clip, { headers: { range: "bytes=-6" } });
        expect(offline.status).toBe(206);
        expect(offline.headers.get(offlineHeader)).toBe("1");
        expect(offline.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
        expect([...new Uint8Array(await offline.arrayBuffer())]).toEqual([250, 251, 252, 253, 254, 255]);

        const whole = await ask(clip);
        expect(whole.status).toBe(200);
        expect(whole.headers.get("accept-ranges")).toBe("bytes");
        expect((await whole.arrayBuffer()).byteLength).toBe(256);
    });

    it("answers a blob's bytes off the disk while connected, with no header asked for", async () => {
        expect((await ask("/api/blobs/drawing/content?containerId=c1")).status).toBe(200);
        asked = [];

        const answer = await ask("/api/blobs/drawing/content?containerId=c1");
        expect(answer.status).toBe(200);
        expect(answer.headers.get(fromCopyHeader)).toBe("1");
        expect(await answer.text()).toContain("<svg");
        expect(asked).toEqual([]);
    });
});

/**
 * A request let in without the launch secret — the sandbox's, on Android — writes nothing into the
 * copy (L31, the 14 December review). Any process on this machine can make one.
 */
describe("a request without the launch secret", () => {
    it("is answered by the server, and nothing it is answered is kept", async () => {
        const path = "/api/plugins/note.document/assets/plain.js";
        const answer = await fetch(`http://127.0.0.1:${running.port}${path}`);
        expect(answer.status).toBe(200);
        await answer.arrayBuffer();
        expect(store.get(path)).toBeUndefined();

        // The window's own request for the same path is kept, as before.
        await (await ask(path)).arrayBuffer();
        await vi.waitFor(() => expect(store.get(path)).toBeDefined());
    });
});
