import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LoroDoc } from "loro-crdt";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import { Session } from "../src/session.js";
import { loadKey, Sealer } from "../src/store/crypto.js";
import { Snapshots } from "../src/store/snapshot.js";
import { LocalStore } from "../src/store/store.js";
import { LocalDocuments } from "../src/sync/documents.js";
import { restore } from "../src/sync/restore.js";

/**
 * The copy as something to survive on (ADR 0045).
 *
 * Not a trash can — a deletion on the server is a deletion here — but the two things the "everything"
 * setting is actually for: a server that is down for days, and a server that is not coming back.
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

let dir: string;
let session: Session;
let store: LocalStore;
let documents: LocalDocuments;
let snapshots: Snapshots;

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "note-survival-"));
    session = new Session(join(dir, "session.json"), box, log);
    session.setServerUrl("https://note.example.org");
    const sealer = loadKey(box, session.storeKey(), (value) => session.rememberStoreKey(value))!;
    store = new LocalStore(join(dir, "store.sqlite"), sealer, log);
    documents = new LocalDocuments(store, log);
    snapshots = new Snapshots(store, documents, session, log);

    store.put(`/api/containers/${rootId}/children`, {
        status: 200,
        contentType: "application/json",
        body: Buffer.from(
            JSON.stringify({
                items: [
                    {
                        id: folderId,
                        type: "directory",
                        title: "Project",
                        icon: null,
                        parentId: rootId,
                        updatedAt: "2026-08-18T10:00:00.000Z"
                    },
                    {
                        id: pageId,
                        type: "document",
                        title: "Notes",
                        icon: null,
                        parentId: folderId,
                        updatedAt: "2026-08-19T10:00:00.000Z"
                    }
                ]
            })
        )
    });

    const peer = new LoroDoc();
    peer.getText("content").insert(0, "# Notes\n\nThe thing worth keeping.");
    peer.commit();
    documents.apply(pageId, "content", peer.export({ mode: "snapshot" }));
});

afterEach(() => {
    store?.close();
});

describe("writing a snapshot", () => {
    it("writes the containers, the exact bytes, and the same thing as text", () => {
        const out = join(dir, "snapshot");
        const result = snapshots.write(out);

        expect(result.containers).toBe(2);
        expect(result.documents).toBe(1);

        const containers = JSON.parse(readFileSync(join(out, "containers.json"), "utf8")) as { id: string }[];
        expect(containers.map((container) => container.id).sort()).toEqual([folderId, pageId].sort());

        // The bytes are what restores. The markdown is what survives if this software does not, which
        // is the whole reason the same document is written twice.
        expect(readFileSync(join(out, `documents/${pageId}.loro`)).length).toBeGreaterThan(0);
        expect(readFileSync(join(out, `documents/${pageId}.md`), "utf8")).toContain("The thing worth keeping");
    });

    it("can be read back, and says which files no longer match what was written", () => {
        const out = join(dir, "snapshot");
        snapshots.write(out);

        expect(Snapshots.read(out).damaged).toEqual([]);

        writeFileSync(join(out, `documents/${pageId}.md`), "something else entirely");
        expect(Snapshots.read(out).damaged).toEqual([`documents/${pageId}.md`]);
    });
});

describe("checking the copy", () => {
    it("reads everything back and finds nothing wrong with a healthy one", () => {
        const result = snapshots.check();
        expect(result.unreadable).toEqual([]);
        expect(result.brokenDocuments).toEqual([]);
        expect(result.documents).toBe(1);
    });

    /**
     * A backup nobody has ever read is a hypothesis. This is the case it exists to find: a value the
     * key no longer opens, which is what a changed keyring looks like from in here.
     */
    it("finds a value it can no longer open", () => {
        const stranger = new LocalStore(join(dir, "store.sqlite"), new Sealer(Buffer.alloc(32, 9)), log);
        stranger.put("/api/containers/unreadable", {
            status: 200,
            contentType: "application/json",
            body: Buffer.from("{}")
        });
        stranger.close();

        expect(snapshots.check().unreadable).toContain("/api/containers/unreadable");
    });
});

describe("restoring into a fresh installation", () => {
    let server: Server;
    let url: string;
    let created: { id: string; parentId: string; title: string }[] = [];
    let conflictOn = new Set<string>();

    beforeEach(async () => {
        created = [];
        conflictOn = new Set();
        server = createServer((request, response) => {
            const chunks: Buffer[] = [];
            request.on("data", (chunk: Buffer) => chunks.push(chunk));
            request.on("end", () => {
                const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
                    id: string;
                    parentId: string;
                    title: string;
                };
                if (conflictOn.has(body.id)) {
                    response.writeHead(409, { "content-type": "application/json" });
                    response.end(JSON.stringify({ code: "conflict" }));
                    return;
                }
                created.push(body);
                response.writeHead(200, { "content-type": "application/json" });
                response.end(JSON.stringify({ id: body.id }));
            });
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address();
        url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    });

    afterEach(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    /**
     * The load-bearing detail: every embed, reference and link in this product *is* an id, so a
     * restore that renumbered would come back as a tree full of broken cards.
     */
    it("keeps the ids, and makes parents before children", async () => {
        const adopted: string[] = [];
        const result = await restore({
            serverUrl: url,
            token: "a-token",
            containers: snapshots.containers(),
            rootId: "01a0-new-root",
            log,
            onRestored: (id) => adopted.push(id)
        });

        expect(result.failed).toEqual([]);
        expect(created.map((container) => container.id)).toEqual([folderId, pageId]);
        expect(created[1]?.parentId).toBe(folderId);
        // Everything that now exists has its document pushed after it — including the folder, which
        // has none, because "the row exists" says nothing about what is in it.
        expect(adopted).toEqual([folderId, pageId]);
    });

    it("puts a container whose parent is not in the copy under the new root", async () => {
        // As if only the page had ever been seen: its parent is a container this machine never held.
        await restore({
            serverUrl: url,
            token: "a-token",
            containers: [
                {
                    id: pageId,
                    type: "document",
                    title: "Notes",
                    icon: null,
                    parentId: "01a0-never-seen",
                    updatedAt: "2026-08-19T10:00:00.000Z"
                }
            ],
            rootId: "01a0-new-root",
            log
        });

        expect(created[0]?.parentId).toBe("01a0-new-root");
    });

    /** Restoring tens of gigabytes over a home connection will be interrupted. */
    it("is resumable: what is already there is left alone and still pushed", async () => {
        conflictOn.add(folderId);

        const adopted: string[] = [];
        const result = await restore({
            serverUrl: url,
            token: "a-token",
            containers: snapshots.containers(),
            rootId: "01a0-new-root",
            log,
            onRestored: (id) => adopted.push(id)
        });

        expect(result.skipped).toBe(1);
        expect(result.created).toBe(1);
        expect(result.failed).toEqual([]);
        expect(adopted).toContain(folderId);
    });
});
