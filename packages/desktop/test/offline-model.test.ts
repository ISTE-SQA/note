import { createServer, type Server } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Container } from "@note/protocol";
import { createLogger } from "../src/logger.js";
import { LocalOrigin, launchHeader, type RunningOrigin } from "../src/origin.js";
import { copyFirstHeader, fromCopyHeader, offlineHeader } from "../src/origin/headers.js";
import { Session } from "../src/session.js";
import { ShellSource } from "../src/shell-source.js";
import { loadKey } from "../src/store/crypto.js";
import { LocalDatabase } from "../src/store/database.js";
import { ContainerModel } from "../src/store/model.js";
import { Projection } from "../src/store/projection.js";
import { LocalStore } from "../src/store/store.js";
import { LocalDocuments } from "../src/sync/documents.js";
import { mintedOfflineToken } from "./harness/offline-token.js";
import { tempDir } from "./harness/tmp.js";

/**
 * The questions the copy could never answer, asked of the copy (ADR 0041).
 *
 * This is the suite that would have caught the bug the whole change is for, so every case below is
 * one the response cache is **structurally** unable to pass: the level is copied exactly once, by the
 * URL the walk uses, and then asked for in the shapes the product actually asks in. Under URL keying
 * each of those is a different key, so each was a 503 on a machine holding every row involved.
 */

const log = createLogger({ level: "error", console: false });
const box = {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(`enc:${plain}`, "utf8"),
    decryptString: (encrypted: Buffer) => encrypted.toString("utf8").replace(/^enc:/, "")
};

const parent = "01a00000-0000-7000-8000-00000000cccc";
const id = (n: number) => `01a00000-0000-7000-8000-0000000000${String(n).padStart(2, "0")}`;

function container(overrides: Partial<Container> & { id: string }): Container {
    return {
        type: "document",
        pluginId: "document",
        parentId: parent,
        sortKey: "a0",
        title: "",
        icon: null,
        color: null,
        ownerId: "01a00000-0000-7000-8000-0000000000aa",
        config: null,
        linkTo: null,
        hasChildren: false,
        permission: "edit",
        createdAt: "2026-08-17T10:00:00.000Z",
        updatedAt: "2026-08-18T10:00:00.000Z",
        sourceCreatedAt: null,
        sourceUpdatedAt: null,
        deletedAt: null,
        ...overrides
    };
}

/** The PDF attached to a paper, as `GET /api/containers/:id/blobs` lists it. */
const paperPdf = {
    id: "01a00000-0000-7000-8000-000000000b0b",
    sha256: "a".repeat(64),
    size: 16,
    contentType: "application/pdf",
    status: "ready",
    safety: "safe",
    extractionStatus: "ready",
    createdAt: "2026-08-18T10:00:00.000Z"
};

/** A picture that is the export of something, and what it is the export of — see the source tests. */
const drawing = "01a00000-0000-7000-8000-000000000d0d";
let exportedFrom = id(1);

const children = [
    container({ id: id(1), title: "Bread", sortKey: "a1" }),
    container({ id: id(2), title: "apricot", sortKey: "a2" }),
    container({ id: id(3), title: "Cider", sortKey: "a3" })
];

let dir: string;
let upstream: Server;
let origin: LocalOrigin;
let running: RunningOrigin;
let store: LocalStore;
let database: LocalDatabase;
let projection: Projection;
let answering = true;
let session: Session;
/** Every URL the server was asked, so a test can say the copy answered without it. */
let asked: string[] = [];

/** The sync socket, as far as the origin can see it: up or down, and told when the server answered. */
let gateway: { online: boolean; woken: number; handleUpgrade: () => void; serverAnswered: () => void };

beforeEach(async () => {
    answering = true;
    exportedFrom = id(1);
    asked = [];
    upstream = createServer((request, response) => {
        asked.push(request.url ?? "");
        if (!answering) {
            request.socket.destroy();
            return;
        }
        // The PDF's bytes, under the URL `lib/blobs.ts` builds — its own content type, so it goes
        // ahead of the JSON header every other answer here shares.
        if (
            request.url === `/api/blobs/${paperPdf.id}/content?containerId=${parent}` ||
            request.url === `/api/blobs/${paperPdf.id}/content?containerId=${id(1)}`
        ) {
            response.writeHead(200, { "content-type": "application/pdf" });
            response.end("%PDF-1.7 a paper");
            return;
        }
        // Saved, as the server answers a save: named after the container in `content-disposition`.
        if (request.url === `/api/blobs/${paperPdf.id}/content?containerId=${id(1)}&download=1`) {
            response.writeHead(200, {
                "content-type": "application/pdf",
                "content-disposition": `attachment; filename="Bread.pdf"; filename*=UTF-8''Bread.pdf`
            });
            response.end("%PDF-1.7 a paper");
            return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        if (request.url === "/api/health") {
            response.end(JSON.stringify({ status: "ok" }));
            return;
        }
        // The **one** URL the walk uses, and the only one this server ever answers. Everything the
        // tests ask for afterwards is a different key, which is the point.
        if (request.url === `/api/containers/${parent}/children?limit=200`) {
            response.end(JSON.stringify({ items: children, nextCursor: null }));
            return;
        }
        if (request.url === `/api/containers/${id(1)}/text`) {
            response.end(JSON.stringify({ text: "a loaf", source: "document", truncated: false }));
            return;
        }
        // What two files are pictures of: nothing, and the first child of the level.
        if (request.url === `/api/blobs/${paperPdf.id}/source?containerId=${parent}`) {
            response.end(JSON.stringify({ containerId: null }));
            return;
        }
        if (request.url === `/api/blobs/${drawing}/source?containerId=${parent}`) {
            response.end(JSON.stringify({ containerId: exportedFrom }));
            return;
        }
        // The listing the walk fetches. Never the blob's own row — nothing has ever asked for that.
        if (request.url === `/api/containers/${parent}/blobs`) {
            response.end(JSON.stringify([paperPdf]));
            return;
        }
        response.writeHead(404);
        response.end("{}");
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address();
    const upstreamUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

    dir = tempDir("note-offline-model-");
    mkdirSync(join(dir, "bundled"), { recursive: true });
    writeFileSync(join(dir, "bundled", "index.html"), "<!doctype html>");

    session = new Session(join(dir, "session.json"), box, log);
    session.setServerUrl(upstreamUrl);
    const sealer = loadKey(box, session.storeKey(), (value) => session.rememberStoreKey(value))!;
    store = new LocalStore(join(dir, "store.sqlite"), sealer, log);
    database = new LocalDatabase(dir, sealer, log);
    await database.open();
    projection = new Projection(database, store, new LocalDocuments(store, log), log);
    const shell = new ShellSource({ bundled: join(dir, "bundled"), cacheRoot: join(dir, "cache"), session, log });
    gateway = { online: true, woken: 0, handleUpgrade: () => {}, serverAnswered: () => void (gateway.woken += 1) };
    origin = new LocalOrigin({
        session,
        shell,
        log,
        store,
        projection,
        model: new ContainerModel(database),
        gateway
    });
    running = await origin.start();
});

afterEach(async () => {
    await origin?.stop();
    await database?.close();
    store?.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
});

const ask = (path: string): Promise<Response> =>
    fetch(`http://127.0.0.1:${running.port}${path}`, { headers: { [launchHeader]: running.secret } });

/** Copies the level exactly as the walk does — one URL, one `limit`, once — and goes offline. */
async function copyTheLevelAndDisconnect(): Promise<void> {
    const warmed = await ask(`/api/containers/${parent}/children?limit=200`);
    expect(warmed.status).toBe(200);
    // The proxy hands the response back before it writes the projection; the model is asked next.
    await projection.flush();
    answering = false;
    // One request that has to find out, as the shell's probe does: a read the copy answers whole never
    // goes to the network (ADR 0135), so until something does, this process has no reason to think the
    // server has gone.
    await ask("/api/health");
}

describe("a level copied once", () => {
    it("answers a listing asked for with a different limit", async () => {
        await copyTheLevelAndDisconnect();

        // `?limit=500` is what mediawiki's page, rocketchat's conversation and literature's index
        // ask with. Under URL keying this key was never written by anything and never could be.
        const page = await ask(`/api/containers/${parent}/children?limit=500`);
        expect(page.status).toBe(200);
        expect(page.headers.get(offlineHeader)).toBe("1");
        expect(((await page.json()) as { items: Container[] }).items.map((item) => item.id)).toEqual([
            id(1),
            id(2),
            id(3)
        ]);
    });

    it("answers a listing asked for in an order it was never copied in", async () => {
        await copyTheLevelAndDisconnect();

        const page = await ask(`/api/containers/${parent}/children?limit=200&sort=title&dir=asc`);
        expect(page.status).toBe(200);
        expect(((await page.json()) as { items: Container[] }).items.map((item) => item.title)).toEqual([
            "apricot",
            "Bread",
            "Cider"
        ]);
    });

    it("answers a filtered listing, which is a question nothing ever copied", async () => {
        await copyTheLevelAndDisconnect();

        const page = await ask(`/api/containers/${parent}/children?limit=200&query=cid`);
        expect(((await page.json()) as { items: Container[] }).items.map((item) => item.id)).toEqual([id(3)]);
    });

    it("pages it in a size nobody fetched, cursor and all", async () => {
        await copyTheLevelAndDisconnect();

        const first = (await (await ask(`/api/containers/${parent}/children?limit=2`)).json()) as {
            items: Container[];
            nextCursor: string | null;
        };
        expect(first.items.map((item) => item.id)).toEqual([id(1), id(2)]);
        expect(first.nextCursor).toBe(id(2));

        const second = (await (
            await ask(`/api/containers/${parent}/children?limit=2&after=${first.nextCursor!}`)
        ).json()) as { items: Container[]; nextCursor: string | null };
        expect(second.items.map((item) => item.id)).toEqual([id(3)]);
        expect(second.nextCursor).toBeNull();
    });

    it("answers a batch read, whose URL no walk can ever have fetched", async () => {
        await copyTheLevelAndDisconnect();

        // The ids are assembled at render time. There is no key here that could have been filled,
        // which is why this route spent a release as a guaranteed 503 wearing the words "not copied
        // yet" — a mail's attachment cards, a whole RocketChat conversation.
        const batch = await ask(`/api/containers/batch?ids=${id(3)},${id(1)}`);
        expect(batch.status).toBe(200);
        expect(((await batch.json()) as { items: Container[] }).items.map((item) => item.id)).toEqual([id(3), id(1)]);
    });

    it("answers for one container the walk never fetched on its own", async () => {
        await copyTheLevelAndDisconnect();

        // It arrived inside its parent's listing and nowhere else, which is true of nearly every
        // container in a copy.
        const one = await ask(`/api/containers/${id(2)}`);
        expect(one.status).toBe(200);
        expect((await one.json()) as Container).toEqual(children[1]);
    });

    it("still says it cannot when it has not seen the level to its end", async () => {
        // Nothing was copied at all: no listing, no rows.
        answering = false;

        const page = await ask(`/api/containers/${parent}/children?limit=200`);
        expect(page.status).toBe(503);
        expect(page.headers.get(offlineHeader)).toBe("1");
        // "Not copied yet" and "this needs the server" are different sentences, and only one of them
        // is worth waiting on. See `store/offline.ts`.
        expect((await page.json()) as { copyable: boolean }).toMatchObject({ copyable: true });
    });

    it("answers with what has arrived, not with what has been written down", async () => {
        /*
         * **No `projection.flush()` anywhere in this test**, and that is the whole assertion.
         *
         * The projection batches on a 750 ms timer, because PGlite is single-connection. That was
         * free while it only fed search and stopped being free when it started answering reads: a
         * pass finishes, the window reloads, and the sidebar draws the level as it was *before* the
         * pass, because its rows are still in the queue. Caught in `e2e-offline`, where the listing
         * was answered 320 ms before the drain that would have put the new container in it — and the
         * response cache never had the problem, because `store.put` is synchronous.
         */
        const warmed = await ask(`/api/containers/${parent}/children?limit=200`);
        expect(warmed.status).toBe(200);
        answering = false;

        const page = await ask(`/api/containers/${parent}/children?limit=500`);
        expect(page.status).toBe(200);
        expect(((await page.json()) as { items: Container[] }).items).toHaveLength(3);
    });

    it("keeps the platform's own text projection for a container", async () => {
        await ask(`/api/containers/${id(1)}/text`);
        await projection.flush();
        answering = false;

        const text = await ask(`/api/containers/${id(1)}/text`);
        expect(text.status).toBe(200);
        expect(await text.json()).toEqual({ text: "a loaf", source: "document", truncated: false });
    });
});

/**
 * A file the copy holds in full (ADR 0103), asked for the way a viewer asks for it.
 *
 * The bytes were never the hard part: the file push copies them and the walk covers for it, so a
 * machine set to "Everything" **had** the PDF. What it could not answer was the blob's own row —
 * `GET /api/blobs/:id`, which the file view fetches first because it carries the safety flag and
 * gates everything else on it. Classified `copy`, it was a URL no walk has ever fetched: the
 * guaranteed 503 that `store/offline.ts` warns about in its own comments. So a paper's PDF, fully
 * copied, would not open, and the reason reached the reader as `Request failed with 503`.
 *
 * These are the three requests that view makes, in order, on a machine with no server.
 */
/**
 * A tree read the window asks for copy-first, **with the server there** (ADR 0135). On a slow
 * connection a folder that waits for the server does not open, on a machine holding every row in it.
 */
describe("a tree read asked for copy-first while connected", () => {
    const early = (path: string): Promise<Response> =>
        fetch(`http://127.0.0.1:${running.port}${path}`, {
            headers: { [launchHeader]: running.secret, [copyFirstHeader]: "1" }
        });

    async function copyTheLevel(): Promise<void> {
        const warmed = await ask(`/api/containers/${parent}/children?limit=200`);
        expect(warmed.status).toBe(200);
        await projection.flush();
        asked = [];
    }

    it("answers a level out of the copy without asking the server, as early rather than offline", async () => {
        await copyTheLevel();

        const page = await early(`/api/containers/${parent}/children?limit=500`);
        expect(page.status).toBe(200);
        expect(page.headers.get(fromCopyHeader)).toBe("1");
        // Offline would tell the shell the server has gone, and it has not.
        expect(page.headers.get(offlineHeader)).toBeNull();
        expect(((await page.json()) as { items: Container[] }).items.map((item) => item.id)).toEqual([
            id(1),
            id(2),
            id(3)
        ]);
        expect(asked).toEqual([]);
    });

    it("answers one container and a batch out of the copy too", async () => {
        await copyTheLevel();

        const one = await early(`/api/containers/${id(2)}`);
        expect(one.headers.get(fromCopyHeader)).toBe("1");
        expect((await one.json()) as Container).toEqual(children[1]);
        const batch = await early(`/api/containers/batch?ids=${id(3)},${id(1)}`);
        expect(batch.headers.get(fromCopyHeader)).toBe("1");
        expect(asked).toEqual([]);
    });

    /**
     * The session this copy belongs to, as the window carries it. See `carriesThisSession`
     * (origin/held-session.ts).
     */
    const mine = async (path: string): Promise<Response> =>
        fetch(`http://127.0.0.1:${running.port}${path}`, {
            headers: {
                [launchHeader]: running.secret,
                authorization: `Bearer ${await mintedOfflineToken(session, running)}`
            }
        });

    it("answers the same read without the header from the copy too, and that is the answer (ADR 0135)", async () => {
        await copyTheLevel();

        const page = await mine(`/api/containers/${parent}/children?limit=200`);
        expect(page.status).toBe(200);
        // Not marked: a shell that did not ask copy-first has nothing to ask again, and the push keeps
        // the copy level — a second read behind every answer is exactly what ADR 0135 removed.
        expect(page.headers.get(fromCopyHeader)).toBeNull();
        expect(page.headers.get(offlineHeader)).toBeNull();
        expect(((await page.json()) as { items: unknown[] }).items.length).toBeGreaterThan(0);
        expect(asked).toEqual([]);
    });

    it("still goes to the server without the header for a level the copy has not seen to its end", async () => {
        const page = await ask(`/api/containers/${parent}/children?limit=200`);
        expect(page.status).toBe(200);
        expect(asked).toEqual([`/api/containers/${parent}/children?limit=200`]);
    });

    it("asks once behind a whole answer whether the server is back, while the sync socket is down", async () => {
        // The copy is only as fresh as the push, and every read reaching the server used to be what
        // woke the socket from its backoff — the copy answers those now, so it has to ask instead.
        await copyTheLevel();
        gateway.online = false;
        gateway.woken = 0;

        await mine(`/api/containers/${parent}/children?limit=200`);
        await mine(`/api/containers/${parent}/children?limit=200`);
        await new Promise((resolve) => setTimeout(resolve, 200));

        expect(asked).toEqual(["/api/health"]);
        expect(gateway.woken).toBe(1);
    });

    it("asks nothing behind a whole answer while the sync socket is keeping the copy level", async () => {
        await copyTheLevel();

        await mine(`/api/containers/${parent}/children?limit=200`);
        await new Promise((resolve) => setTimeout(resolve, 200));

        expect(asked).toEqual([]);
    });

    it("leaves a read carrying somebody else's credential, or none that is one, to the server", async () => {
        // The server's 401 is what signs a window out; an answer from here would have hidden it.
        await copyTheLevel();

        await fetch(`http://127.0.0.1:${running.port}/api/containers/${parent}/children?limit=200`, {
            headers: { [launchHeader]: running.secret, authorization: "Bearer nonsense.that.is.not.a.token" }
        });
        await ask(`/api/containers/${parent}/children?limit=200`);
        expect(asked).toEqual([
            `/api/containers/${parent}/children?limit=200`,
            `/api/containers/${parent}/children?limit=200`
        ]);
    });

    it("goes to the server for a level the copy has not seen to its end", async () => {
        const page = await early(`/api/containers/${parent}/children?limit=200`);
        expect(page.status).toBe(200);
        expect(page.headers.get(fromCopyHeader)).toBeNull();
        expect(asked).toEqual([`/api/containers/${parent}/children?limit=200`]);
    });

    it("is not offered for a read outside the tree", async () => {
        await copyTheLevel();

        const text = await early(`/api/containers/${id(1)}/text`);
        expect(text.headers.get(fromCopyHeader)).toBeNull();
        expect(asked).toEqual([`/api/containers/${id(1)}/text`]);
    });
});

describe("a file the copy holds", () => {
    async function copyTheFileAndDisconnect(): Promise<void> {
        expect((await ask(`/api/containers/${parent}/blobs`)).status).toBe(200);
        expect((await ask(`/api/blobs/${paperPdf.id}/content?containerId=${parent}`)).status).toBe(200);
        await projection.flush();
        answering = false;
    }

    it("answers the blob row the viewer reads the safety flag from", async () => {
        await copyTheFileAndDisconnect();

        const row = await ask(`/api/blobs/${paperPdf.id}?containerId=${parent}`);
        expect(row.status).toBe(200);
        expect(row.headers.get(offlineHeader)).toBe("1");
        expect(await row.json()).toMatchObject({ id: paperPdf.id, contentType: "application/pdf", safety: "safe" });
    });

    it("answers all three of the requests that open a PDF", async () => {
        await copyTheFileAndDisconnect();

        const listing = await ask(`/api/containers/${parent}/blobs`);
        const row = await ask(`/api/blobs/${paperPdf.id}?containerId=${parent}`);
        const content = await ask(`/api/blobs/${paperPdf.id}/content?containerId=${parent}`);
        expect([listing.status, row.status, content.status]).toEqual([200, 200, 200]);
        expect(await content.text()).toContain("%PDF");
    });

    /**
     * Save asks with one parameter more than the viewer does, and the copy is keyed by the whole URL,
     * so the button beside a picture that had just drawn was a 503 of its own.
     */
    it("answers a download, which asks with a parameter nothing copies", async () => {
        await copyTheFileAndDisconnect();

        const download = await ask(`/api/blobs/${paperPdf.id}/content?containerId=${parent}&download=1`);
        expect(download.status).toBe(200);
        // The level itself is not a row this copy holds, so the name is the server's own fallback, with
        // the extension the type says.
        expect(download.headers.get("content-disposition")).toBe(
            `attachment; filename="${paperPdf.id}.pdf"; filename*=UTF-8''${paperPdf.id}.pdf`
        );
        expect(await download.text()).toContain("%PDF");
    });

    /**
     * Named after the container, as the server names it. A browser takes the name from the link's
     * `download` attribute, but an Android WebView hands its download manager only the URL and these
     * headers, and a bare `attachment` saved every file there as `content.bin`.
     */
    it("names a download after the container it was asked through", async () => {
        expect((await ask(`/api/containers/${parent}/children?limit=200`)).status).toBe(200);
        expect((await ask(`/api/blobs/${paperPdf.id}/content?containerId=${id(1)}`)).status).toBe(200);
        await projection.flush();
        answering = false;

        const download = await ask(`/api/blobs/${paperPdf.id}/content?containerId=${id(1)}&download=1`);
        expect(download.status).toBe(200);
        expect(download.headers.get("content-disposition")).toBe(
            `attachment; filename="Bread.pdf"; filename*=UTF-8''Bread.pdf`
        );
    });

    /**
     * The proxy keeps what it forwards, and the copy keeps no headers: the second save of a file was
     * answered out of the copy with no name at all, online or not (reported 2026-10-07).
     */
    it("names a download it answers out of what it stored from the first one", async () => {
        expect((await ask(`/api/containers/${parent}/children?limit=200`)).status).toBe(200);
        const url = `/api/blobs/${paperPdf.id}/content?containerId=${id(1)}&download=1`;
        const named = `attachment; filename="Bread.pdf"; filename*=UTF-8''Bread.pdf`;
        const first = await ask(url);
        expect(first.headers.get("content-disposition")).toBe(named);
        await first.text();
        await projection.flush();

        const again = await ask(url);
        expect(again.headers.get(fromCopyHeader)).toBe("1");
        expect(again.headers.get("content-disposition")).toBe(named);
        expect(await again.text()).toContain("%PDF");

        answering = false;
        const offline = await ask(url);
        expect(offline.status).toBe(200);
        expect(offline.headers.get("content-disposition")).toBe(named);
    });

    /**
     * **Saving a file the window has already drawn costs no transfer** (2026-12-14). The image
     * viewer's Download button and the file view's ask with `&download=1`; the copy holds the bytes
     * under the plain URL the window drew them from, and online that lookup missed, so every save
     * fetched the whole file from the server again. Answered from the copy, named, with the
     * extension its type says.
     */
    it("answers a download of bytes it already drew from the copy, online, without the server", async () => {
        expect((await ask(`/api/containers/${parent}/children?limit=200`)).status).toBe(200);
        const drawn = await ask(`/api/blobs/${paperPdf.id}/content?containerId=${id(1)}`);
        expect(await drawn.text()).toContain("%PDF");
        await projection.flush();
        asked = [];

        const download = await ask(`/api/blobs/${paperPdf.id}/content?containerId=${id(1)}&download=1`);
        expect(download.status).toBe(200);
        expect(download.headers.get(fromCopyHeader)).toBe("1");
        expect(download.headers.get("content-disposition")).toBe(
            `attachment; filename="Bread.pdf"; filename*=UTF-8''Bread.pdf`
        );
        expect(await download.text()).toContain("%PDF");
        expect(asked.filter((url) => url.includes("/content"))).toEqual([]);
    });

    /** A blob this machine has genuinely never been told about is still an honest refusal. */
    it("still refuses a file it has never seen, in the shape the shell can read", async () => {
        await copyTheFileAndDisconnect();

        const missing = await ask(`/api/blobs/01a00000-0000-7000-8000-00000000dead?containerId=${parent}`);
        expect(missing.status).toBe(503);
        /*
         * **The envelope, which is the whole of why any of this reached anybody as a bare number.**
         * `lib/api.ts` reads `error.error.message` and falls back to `Request failed with ${status}`,
         * and this file wrote `{ code, message }` one level up from that — so every sentence the app
         * composed about being offline was discarded at the last hop.
         */
        expect(await missing.json()).toMatchObject({
            error: {
                code: "offline",
                message: "There is no server, and this has not been copied to this machine yet."
            },
            copyable: true
        });
    });

    it("says a route that needs the server needs the server, rather than saying it may yet arrive", async () => {
        await copyTheFileAndDisconnect();

        const trash = await ask("/api/containers/trash");
        expect(trash.status).toBe(503);
        expect(await trash.json()).toMatchObject({
            error: { code: "offline", message: "This needs the server." },
            copyable: false
        });
    });
});

/**
 * What a file is a picture of, answered from the copy while connected (ADR 0135).
 *
 * A chat transcript holds its rows back until every message's files are known, and this read was
 * forwarded on every open although the walk had kept the server's answer — so on a phone every room
 * with a picture in it waited a round trip, every time.
 */
describe("a blob's source, while connected", () => {
    async function signedIn(): Promise<(path: string) => Promise<Response>> {
        const me = "01a00000-0000-7000-8000-0000000000aa";
        session.rememberUser({
            id: me,
            email: "me@note.example.org",
            displayName: "Me",
            role: "admin",
            totpEnabled: false,
            settings: {},
            createdAt: "2026-08-01T10:00:00.000Z"
        });
        const claims = { sub: me, exp: Math.floor(Date.now() / 1000) + 600 };
        const token = `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
        return (path) =>
            fetch(`http://127.0.0.1:${running.port}${path}`, {
                headers: { [launchHeader]: running.secret, authorization: `Bearer ${token}` }
            });
    }

    async function copyTheLevel(): Promise<void> {
        expect((await ask(`/api/containers/${parent}/children?limit=200`)).status).toBe(200);
        await projection.flush();
    }

    it("answers from the server's kept answer, and does not ask again", async () => {
        const mine = await signedIn();
        const path = `/api/blobs/${paperPdf.id}/source?containerId=${parent}`;
        expect(await (await mine(path)).json()).toEqual({ containerId: null });
        asked = [];

        const again = await mine(path);
        expect(again.status).toBe(200);
        expect(again.headers.get(offlineHeader)).toBeNull();
        expect(await again.json()).toEqual({ containerId: null });
        expect(asked).toEqual([]);
    });

    it("answers with a source the copy holds", async () => {
        const mine = await signedIn();
        await copyTheLevel();
        const path = `/api/blobs/${drawing}/source?containerId=${parent}`;
        await mine(path);
        asked = [];

        expect(await (await mine(path)).json()).toEqual({ containerId: id(1) });
        expect(asked).toEqual([]);
    });

    it("asks the server again when the source it named is not in the copy", async () => {
        // Deleted, or out of reach since: the copy forgets those, and an embed nobody can open is not
        // an answer to draw.
        const mine = await signedIn();
        await copyTheLevel();
        exportedFrom = "01a00000-0000-7000-8000-00000000beef";
        const path = `/api/blobs/${drawing}/source?containerId=${parent}`;
        await mine(path);
        asked = [];

        await mine(path);
        expect(asked).toEqual([path]);
    });
});
