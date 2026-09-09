import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LoroDoc } from "loro-crdt";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import { Session } from "../src/session.js";
import { loadKey, Sealer } from "../src/store/crypto.js";
import { LocalDatabase } from "../src/store/database.js";
import { ContainerModel } from "../src/store/model.js";
import { Projection } from "../src/store/projection.js";
import { Snapshots, snapshotVersion, UnreadableSnapshot, type StoredContainer } from "../src/store/snapshot.js";
import { LocalStore } from "../src/store/store.js";
import { LocalDocuments } from "../src/sync/documents.js";
import { restore } from "../src/sync/restore.js";

/**
 * The copy as something to survive on (ADR 0045, ADR 0120).
 *
 * Not a trash can — a deletion on the server is a deletion here — but the two things the "everything"
 * setting is actually for: a server that is down for days, and a server that is not coming back.
 *
 * The second half of this file is about the difference between a restore that puts a **tree of
 * names** on a new server and one that puts the instance back: the documents, the files, and the
 * configuration that says what a container is for.
 */

const log = createLogger({ level: "error", console: false });
const box = {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(`enc:${plain}`, "utf8"),
    decryptString: (encrypted: Buffer) => encrypted.toString("utf8").replace(/^enc:/, "")
};

const rootId = "01a00000-0000-7000-8000-0000000000ff";
const folderId = "01a00000-0000-7000-8000-00000000aaaa";
const pageId = "01a00000-0000-7000-8000-00000000bbbb";
const siteId = "01a00000-0000-7000-8000-00000000cccc";
const wikiPageId = "01a00000-0000-7000-8000-00000000dddd";
const linkId = "01a00000-0000-7000-8000-00000000eeee";
const blobId = "01a00000-0000-7000-8000-000000000b0b";
const me = "01a00000-0000-7000-8000-000000000001";
const somebodyElse = "01a00000-0000-7000-8000-000000000002";

/** A container as a snapshot holds one, for the tests that build a copy by hand. */
const row = (fields: Partial<StoredContainer> & Pick<StoredContainer, "id" | "type">): StoredContainer => ({
    title: "",
    icon: null,
    parentId: null,
    updatedAt: "2026-08-19T10:00:00.000Z",
    config: null,
    linkTo: null,
    color: null,
    ownerId: null,
    ...fields
});

let dir: string;
let session: Session;
let store: LocalStore;
let documents: LocalDocuments;
let snapshots: Snapshots;
let database: LocalDatabase;
let projection: Projection;

/**
 * The fields every real listing carries and no fixture used to.
 *
 * A snapshot is built from the model now rather than from a walk over the response cache, and the
 * model will not serve a container it has only seen *mentioned* — three fields under the right names
 * are not a container (see `store/database.ts` on `complete`). These fixtures described listings the
 * platform has never sent, and passed anyway, which is the drift this whole change is about.
 */
const asListed = (item: Record<string, unknown>): Record<string, unknown> => ({
    pluginId: "note.core",
    sortKey: "a0",
    color: null,
    config: null,
    linkTo: null,
    icon: null,
    hasChildren: false,
    permission: "admin",
    createdAt: "2026-08-17T10:00:00.000Z",
    deletedAt: null,
    ...item
});

beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "note-survival-"));
    session = new Session(join(dir, "session.json"), box, log);
    session.setServerUrl("https://note.example.org");
    session.rememberUser({
        id: me,
        email: "me@note.example.org",
        displayName: "Me",
        role: "admin",
        totpEnabled: false,
        settings: {},
        createdAt: "2026-08-01T10:00:00.000Z"
    });
    const sealer = loadKey(box, session.storeKey(), (value) => session.rememberStoreKey(value))!;
    store = new LocalStore(join(dir, "store.sqlite"), sealer, log);
    documents = new LocalDocuments(store, log);
    database = new LocalDatabase(join(dir, "index.pglite"), sealer, log);
    await database.open();
    projection = new Projection(database, store, documents, log);
    snapshots = new Snapshots(store, documents, session, log, new ContainerModel(database));

    const listing = Buffer.from(
        JSON.stringify({
            nextCursor: null,
            items: [
                asListed({
                    id: folderId,
                    type: "directory",
                    title: "Project",
                    icon: null,
                    parentId: rootId,
                    color: "teal",
                    ownerId: me,
                    updatedAt: "2026-08-18T10:00:00.000Z"
                }),
                asListed({
                    id: pageId,
                    type: "document",
                    title: "Notes",
                    icon: null,
                    parentId: folderId,
                    ownerId: me,
                    updatedAt: "2026-08-19T10:00:00.000Z"
                }),
                // An account container: everything about it that is not a credential is in its
                // configuration, and the platform has already taken the credential out (ADR 0010).
                asListed({
                    id: siteId,
                    type: "mediawiki-site",
                    title: "Uni wiki",
                    icon: "book-open",
                    parentId: folderId,
                    ownerId: me,
                    config: { url: "https://wiki.example.org", auth: "password", username: "me" },
                    updatedAt: "2026-08-19T11:00:00.000Z"
                }),
                // A mirrored page. `pageId` in its config is how the next mirror pass recognises
                // it; without that the mirror makes a second row for every page on the wiki.
                asListed({
                    id: wikiPageId,
                    type: "mediawiki-page",
                    title: "Main Page",
                    icon: "file-text",
                    parentId: siteId,
                    ownerId: somebodyElse,
                    config: { pageId: 1, revisionId: 7 },
                    updatedAt: "2026-08-19T12:00:00.000Z"
                }),
                asListed({
                    id: linkId,
                    type: "link",
                    title: "The notes, again",
                    icon: null,
                    parentId: folderId,
                    ownerId: me,
                    linkTo: pageId,
                    updatedAt: "2026-08-19T13:00:00.000Z"
                })
            ]
        })
    );
    const listingPath = `/api/containers/${rootId}/children?limit=200`;
    store.put(listingPath, { status: 200, contentType: "application/json", body: listing });
    projection.absorb("application/json", listing, listingPath);

    // What the walk keeps for a container's files: the listing, and the bytes under the URL a client
    // would have asked for them with.
    const blobs = Buffer.from(
        JSON.stringify([
            {
                id: blobId,
                sha256: "a".repeat(64),
                size: 11,
                contentType: "text/plain",
                status: "ready",
                safety: "safe",
                extractionStatus: "ready",
                createdAt: "2026-08-19T10:00:00.000Z"
            }
        ])
    );
    const blobsPath = `/api/containers/${pageId}/blobs`;
    store.put(blobsPath, { status: 200, contentType: "application/json", body: blobs });
    projection.absorb("application/json", blobs, blobsPath);
    await projection.flush();

    store.put(`/api/blobs/${blobId}/content?containerId=${pageId}`, {
        status: 200,
        contentType: "text/plain",
        body: Buffer.from("the report")
    });

    const peer = new LoroDoc();
    peer.getText("content").insert(0, "# Notes\n\nThe thing worth keeping.");
    peer.commit();
    documents.apply(pageId, "content", peer.export({ mode: "snapshot" }));
});

afterEach(async () => {
    await database?.close();
    store?.close();
});

describe("writing a snapshot", () => {
    it("writes the containers, the exact bytes, and the same thing as text", async () => {
        const out = join(dir, "snapshot");
        const result = await snapshots.write(out);

        expect(result.containers).toBe(5);
        expect(result.documents).toBe(1);

        const containers = JSON.parse(readFileSync(join(out, "containers.json"), "utf8")) as { id: string }[];
        expect(containers.map((container) => container.id).sort()).toEqual(
            [folderId, pageId, siteId, wikiPageId, linkId].sort()
        );

        // The bytes are what restores. The markdown is what survives if this software does not, which
        // is the whole reason the same document is written twice.
        expect(readFileSync(join(out, `documents/${pageId}.loro`)).length).toBeGreaterThan(0);
        expect(readFileSync(join(out, `documents/${pageId}.md`), "utf8")).toContain("The thing worth keeping");
    });

    /**
     * ADR 0120. A wiki with no address is a row, not a wiki — and every one of these was dropped by a
     * writer that kept six fields.
     */
    it("keeps what a container is for, not only what it is called", async () => {
        const out = join(dir, "snapshot");
        await snapshots.write(out);
        const read = Snapshots.read(out);

        const site = read.containers.find((container) => container.id === siteId)!;
        expect(site.config).toEqual({ url: "https://wiki.example.org", auth: "password", username: "me" });
        expect(read.containers.find((container) => container.id === wikiPageId)?.config).toEqual({
            pageId: 1,
            revisionId: 7
        });
        expect(read.containers.find((container) => container.id === linkId)?.linkTo).toBe(pageId);
        expect(read.containers.find((container) => container.id === folderId)?.color).toBe("teal");
        // Which account this is a copy of, so a restore can say how much of it was somebody else's.
        expect(read.account).toBe(me);
    });

    it("writes the files, once each, with a row per container that references them", async () => {
        const out = join(dir, "snapshot");
        const result = await snapshots.write(out);

        expect(result.blobs).toBe(1);
        expect(readFileSync(join(out, `blobs/${blobId}`), "utf8")).toBe("the report");
        const read = Snapshots.read(out);
        expect(read.blobs).toEqual([
            expect.objectContaining({
                id: blobId,
                containerId: pageId,
                sha256: "a".repeat(64),
                contentType: "text/plain"
            })
        ]);
    });

    /**
     * The number is written for the next change, and earns its place by being checked: a directory
     * from a newer installation is a sentence rather than a restore that silently drops whatever
     * that version added.
     */
    it("says which format it is, and refuses one it does not know", async () => {
        const out = join(dir, "snapshot");
        await snapshots.write(out);

        const manifest = join(out, "manifest.json");
        expect(JSON.parse(readFileSync(manifest, "utf8")).version).toBe(snapshotVersion);

        writeFileSync(
            manifest,
            JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), version: snapshotVersion + 1 })
        );
        expect(() => Snapshots.read(out)).toThrow(UnreadableSnapshot);
        expect(() => Snapshots.read(out)).toThrow(/version 2, and this app reads version 1/);
    });

    it("can be read back, and says which files no longer match what was written", async () => {
        const out = join(dir, "snapshot");
        await snapshots.write(out);

        expect(Snapshots.read(out).damaged).toEqual([]);

        writeFileSync(join(out, `documents/${pageId}.md`), "something else entirely");
        expect(Snapshots.read(out).damaged).toEqual([`documents/${pageId}.md`]);
    });

    /** A file whose bytes are not what the manifest says is not offered to the restore at all. */
    it("keeps a damaged file out of the restore", async () => {
        const out = join(dir, "snapshot");
        await snapshots.write(out);
        writeFileSync(join(out, `blobs/${blobId}`), "not those bytes");

        const read = Snapshots.read(out);
        expect(read.damaged).toEqual([`blobs/${blobId}`]);
        expect(read.blobs).toEqual([]);
    });
});

/**
 * The bug this exists to prevent, put back: a snapshot's documents were written, digest-checked on
 * the way back in, and then never read. The push has no second write path for content — it is the
 * peer that sends it (ADR 0042) — so a document that is not in the peer is a document that is not
 * restored, and a fresh installation restored every container empty and reported no failures.
 */
describe("taking a snapshot's documents in", () => {
    it("puts them into a peer that has never seen them", async () => {
        const out = join(dir, "snapshot");
        await snapshots.write(out);

        // A machine with nothing on it: the snapshot directory and an empty copy.
        const fresh = mkdtempSync(join(tmpdir(), "note-fresh-"));
        const other = new Session(join(fresh, "session.json"), box, log);
        const sealer = loadKey(box, other.storeKey(), (value) => other.rememberStoreKey(value))!;
        const store_ = new LocalStore(join(fresh, "store.sqlite"), sealer, log);
        const documents_ = new LocalDocuments(store_, log);
        const snapshots_ = new Snapshots(store_, documents_, other, log);

        expect(documents_.has(pageId, "content")).toBe(false);

        const absorbed = snapshots_.absorb(out);

        expect(absorbed).toEqual({ documents: 1, unreadable: [] });
        expect(documents_.open(pageId, "content").getText("content").toString()).toContain("The thing worth keeping");
        store_.close();
    });

    it("is a merge, so absorbing the same snapshot twice changes nothing", async () => {
        const out = join(dir, "snapshot");
        await snapshots.write(out);

        snapshots.absorb(out);
        snapshots.absorb(out);

        expect(documents.open(pageId, "content").getText("content").toString()).toBe(
            "# Notes\n\nThe thing worth keeping."
        );
    });
});

describe("checking the copy", () => {
    it("reads everything back and finds nothing wrong with a healthy one", async () => {
        const result = await snapshots.check();
        expect(result.unreadable).toEqual([]);
        expect(result.brokenDocuments).toEqual([]);
        expect(result.documents).toBe(1);
    });

    /**
     * A backup nobody has ever read is a hypothesis. This is the case it exists to find: a value the
     * key no longer opens, which is what a changed keyring looks like from in here.
     */
    it("finds a value it can no longer open", async () => {
        /*
         * **A turn, first.** The store commits what a turn of the event loop wrote in one transaction
         * (see `LocalStore.group`), so a second connection opened inside that turn meets an open
         * write lock and is refused with `database is locked`. There is one connection per copy in
         * the app; this test is the only thing in the repo that opens a second, and it is simulating
         * somebody else's key rather than anything the product does.
         */
        await new Promise((resolve) => setImmediate(resolve));
        const stranger = new LocalStore(join(dir, "store.sqlite"), new Sealer(Buffer.alloc(32, 9)), log);
        stranger.put("/api/containers/unreadable", {
            status: 200,
            contentType: "application/json",
            body: Buffer.from("{}")
        });
        stranger.close();

        expect((await snapshots.check()).unreadable).toContain("/api/containers/unreadable");
    });
});

/**
 * A stand-in for the new server: the three routes a restore uses, and the refusals it has to handle.
 * It records what it was sent, because what a restore *sends* is the whole of what a new instance
 * ends up being.
 */
class NewServer {
    readonly created: Record<string, string | null | Record<string, unknown>>[] = [];
    readonly patched: { id: string; body: Record<string, unknown> }[] = [];
    readonly tickets: Record<string, unknown>[] = [];
    readonly uploaded: { id: string; body: Buffer }[] = [];
    /** Ids to answer `409` for: a restore that was interrupted and started again. */
    readonly conflictOn = new Set<string>();
    /** Ids to refuse, with the sentence the real server would have refused them with. */
    readonly refuse = new Map<string, string>();
    /** How many more writes to answer `429` for, as a real one does when the minute is spent. */
    tooMany = 0;
    /** Whether the instance claims to hold a blob's bytes already, so nothing is sent for it. */
    deduplicates = false;
    private server: Server | undefined;
    url = "";

    async start(): Promise<void> {
        this.server = createServer((request, response) => {
            const chunks: Buffer[] = [];
            request.on("data", (chunk: Buffer) => chunks.push(chunk));
            request.on("end", () => {
                const path = (request.url ?? "").split("?")[0] ?? "";
                const raw = Buffer.concat(chunks);
                const say = (status: number, body: unknown, headers: Record<string, string> = {}): void => {
                    response.writeHead(status, { "content-type": "application/json", ...headers });
                    response.end(JSON.stringify(body));
                };

                if (this.tooMany > 0 && request.method !== "GET") {
                    this.tooMany -= 1;
                    // What the platform sends: how long the window has left, and nothing else useful.
                    say(
                        429,
                        { error: { code: "too_many", message: "Too many requests" } },
                        {
                            "x-ratelimit-limit": "600",
                            "x-ratelimit-remaining": "0",
                            "x-ratelimit-reset": "37"
                        }
                    );
                    return;
                }

                if (request.method === "POST" && path === "/api/containers") {
                    const body = JSON.parse(raw.toString("utf8") || "{}") as { id: string };
                    if (this.conflictOn.has(body.id)) {
                        say(409, { error: { code: "conflict", message: "A container with that id already exists" } });
                        return;
                    }
                    const refusal = this.refuse.get(body.id);
                    if (refusal) {
                        say(400, { error: { code: "bad_request", message: refusal } });
                        return;
                    }
                    this.created.push(body as never);
                    say(201, { id: body.id }, { "x-ratelimit-limit": "600", "x-ratelimit-remaining": "599" });
                    return;
                }
                if (request.method === "PATCH" && path.startsWith("/api/containers/")) {
                    this.patched.push({
                        id: path.slice("/api/containers/".length),
                        body: JSON.parse(raw.toString("utf8") || "{}") as Record<string, unknown>
                    });
                    say(200, {});
                    return;
                }
                if (request.method === "POST" && path === "/api/blobs") {
                    const body = JSON.parse(raw.toString("utf8") || "{}") as Record<string, unknown>;
                    this.tickets.push(body);
                    say(201, {
                        blob: { id: blobId },
                        upload: this.deduplicates
                            ? null
                            : {
                                  url: `/api/blobs/${blobId}/content`,
                                  method: "PUT",
                                  headers: { "content-type": String(body.contentType) }
                              }
                    });
                    return;
                }
                if (request.method === "PUT" && path.endsWith("/content")) {
                    this.uploaded.push({ id: path.split("/")[3] ?? "", body: raw });
                    say(200, { id: blobId, status: "ready" });
                    return;
                }
                say(404, { error: { code: "not_found", message: "no such route" } });
            });
        });
        await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
        const address = this.server.address();
        this.url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    }

    async stop(): Promise<void> {
        await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    }
}

describe("restoring into a fresh installation", () => {
    let server: NewServer;
    /** Every wait the push made, so a test can prove it waited without spending the time. */
    let waits: number[];

    const push = (containers: readonly StoredContainer[], extra: Partial<Parameters<typeof restore>[0]> = {}) =>
        restore({
            serverUrl: server.url,
            token: "a-token",
            containers,
            rootId: "01a0-new-root",
            log,
            sleep: async (ms) => {
                waits.push(ms);
            },
            ...extra
        });

    beforeEach(async () => {
        waits = [];
        server = new NewServer();
        await server.start();
    });

    afterEach(async () => {
        await server.stop();
    });

    /**
     * The load-bearing detail: every embed, reference and link in this product *is* an id, so a
     * restore that renumbered would come back as a tree full of broken cards.
     */
    it("keeps the ids, and makes parents before children", async () => {
        const adopted: string[] = [];
        const result = await push(await snapshots.containers(), { onRestored: (id: string) => adopted.push(id) });

        expect(result.failed).toEqual([]);
        expect(server.created.map((container) => container.id)).toEqual([folderId, pageId, siteId, wikiPageId, linkId]);
        expect(server.created[1]?.parentId).toBe(folderId);
        // Everything that now exists has its document pushed after it — including the folder, which
        // has none, because "the row exists" says nothing about what is in it.
        expect(adopted).toContain(folderId);
        expect(adopted).toContain(pageId);
    });

    /** ADR 0120: a container is restored as what it is. */
    it("sends the configuration, the link and the colour with the container", async () => {
        await push(await snapshots.containers());

        expect(server.created.find((container) => container.id === siteId)?.config).toEqual({
            url: "https://wiki.example.org",
            auth: "password",
            username: "me"
        });
        expect(server.created.find((container) => container.id === wikiPageId)?.config).toEqual({
            pageId: 1,
            revisionId: 7
        });
        expect(server.created.find((container) => container.id === linkId)?.linkTo).toBe(pageId);
        expect(server.patched).toEqual([{ id: folderId, body: { color: "teal" } }]);
    });

    /** A link is refused unless what it points at is readable, so the target goes first. */
    it("makes a link after the container it points at", async () => {
        const containers = await snapshots.containers();
        const link = containers.find((container) => container.id === linkId)!;
        // Worst case: the link is first in the list and its target is last.
        const shuffled = [link, ...containers.filter((container) => container.id !== linkId)];

        await push(shuffled);

        const order = server.created.map((container) => container.id);
        expect(order.indexOf(pageId)).toBeLessThan(order.indexOf(linkId));
    });

    it("uploads the files, and sends nothing for bytes the instance already has", async () => {
        const out = join(dir, "snapshot");
        await snapshots.write(out);
        const read = Snapshots.read(out);

        const result = await push(read.containers, { blobs: read.blobs });

        expect(result.files).toBe(1);
        expect(result.failed).toEqual([]);
        expect(server.tickets).toEqual([
            expect.objectContaining({ containerId: pageId, sha256: "a".repeat(64), role: "content", safety: "safe" })
        ]);
        expect(server.uploaded[0]?.body.toString("utf8")).toBe("the report");

        // The second run: the platform recognises the digest, so the reference is recorded and no
        // bytes cross the wire.
        server.deduplicates = true;
        const again = await push(read.containers, { blobs: read.blobs });
        expect(again.files).toBe(0);
        expect(server.uploaded).toHaveLength(1);
    });

    it("puts a container whose parent is not in the copy under the new root", async () => {
        // As if only the page had ever been seen: its parent is a container this machine never held.
        await push([row({ id: pageId, type: "document", title: "Notes", parentId: "01a0-never-seen" })]);

        expect(server.created[0]?.parentId).toBe("01a0-new-root");
    });

    /**
     * A loop between two containers used to lose both: each was sent to the other as a parent, and
     * neither existed. What decides now is whether the parent was actually made.
     */
    it("files a loop at the root rather than losing it", async () => {
        const a = "01a00000-0000-7000-8000-000000000a0a";
        const b = "01a00000-0000-7000-8000-000000000b0c";
        const result = await push([
            row({ id: a, type: "directory", title: "A", parentId: b }),
            row({ id: b, type: "directory", title: "B", parentId: a })
        ]);

        expect(result.created).toBe(2);
        expect(result.failed).toEqual([]);
        // Whichever of the two the walk reaches first is filed at the root; the other goes under it.
        expect(server.created[0]?.parentId).toBe("01a0-new-root");
        expect(server.created[1]?.parentId).toBe(server.created[0]?.id);
    });

    /** The children of a container that could not be made are filed at the root, not lost with it. */
    it("does not lose the children of a container the server refused", async () => {
        server.refuse.set(folderId, "A Directory cannot be put inside a Directory.");

        const result = await push(await snapshots.containers());

        expect(result.failed[0]).toEqual({
            id: folderId,
            reason: "A Directory cannot be put inside a Directory. (400)"
        });
        expect(server.created.find((container) => container.id === pageId)?.parentId).toBe("01a0-new-root");
    });

    /** Restoring tens of gigabytes over a home connection will be interrupted. */
    it("is resumable: what is already there is left alone and still pushed", async () => {
        server.conflictOn.add(folderId);

        const adopted: string[] = [];
        const result = await push(await snapshots.containers(), { onRestored: (id: string) => adopted.push(id) });

        expect(result.skipped).toBe(1);
        expect(result.created).toBe(4);
        expect(result.failed).toEqual([]);
        expect(adopted).toContain(folderId);
    });

    /**
     * The write budget is a minute long and an instance is bigger than a minute (ADR 0120). This used
     * to be counted as a failure, which made a restore stop at the limit **for ever**: the next
     * attempt spent the same budget being told the first six hundred were already there.
     */
    it("waits out the server's rate limit and carries on", async () => {
        server.tooMany = 2;

        const result = await push(await snapshots.containers());

        expect(result.created).toBe(5);
        expect(result.failed).toEqual([]);
        /*
         * The reset the server named, plus the second that stops it asking again a moment too early.
         *
         * A range, because the wait is a real-clock subtraction: `read` stores `Date.now() + 37s` and
         * `untilReset` takes `resetAt - Date.now()`, so a millisecond spent between them is a
         * millisecond off the answer. Asserting 38,000 exactly made this test fail roughly whenever
         * the two calls straddled a tick — the flake is 37,999, and it says nothing is wrong.
         */
        expect(waits).toHaveLength(2);
        for (const wait of waits) {
            expect(wait).toBeGreaterThan(37_900);
            expect(wait).toBeLessThanOrEqual(38_000);
        }
    });

    it("gives up on one container after being refused too many times", async () => {
        server.tooMany = 40;

        const result = await push([(await snapshots.containers())[0]!]);

        expect(result.created).toBe(0);
        expect(result.failed[0]?.reason).toContain("429");
    });

    /**
     * A copy holds what the account could read, and ownership follows the tree (ADR 0116) — so what
     * somebody shared is now this person's. Counted and reported rather than discovered later.
     */
    it("says how much of what it pushed belonged to somebody else", async () => {
        const out = join(dir, "snapshot");
        await snapshots.write(out);
        const read = Snapshots.read(out);

        const result = await push(read.containers, { account: read.account });

        expect(result.inherited).toBe(1);
    });

    /** A failure a person can act on says what the server said, not only what it answered. */
    it("reports the server's own words when it refuses", async () => {
        server.refuse.set(wikiPageId, "A Wiki page cannot be put inside a Directory.");

        const result = await push((await snapshots.containers()).filter((container) => container.id === wikiPageId));

        expect(result.failed).toEqual([
            { id: wikiPageId, reason: "A Wiki page cannot be put inside a Directory. (400)" }
        ]);
    });
});
