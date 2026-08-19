import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LoroDoc } from "loro-crdt";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import { LocalOrigin, launchHeader, offlineHeader, type RunningOrigin } from "../src/origin.js";
import { Session } from "../src/session.js";
import { ShellSource } from "../src/shell-source.js";
import { loadKey } from "../src/store/crypto.js";
import { LocalSearch } from "../src/store/search.js";
import { LocalStore } from "../src/store/store.js";
import { LocalDocuments } from "../src/sync/documents.js";

/**
 * Finding something with no server (ADR 0044).
 *
 * The index is built from two places and it matters which: the containers the copy has seen — mostly
 * from listings, not from fetching each one — and the text of the documents this peer holds. A
 * container whose text lives somewhere this machine has never been is findable by its **title** and
 * no further, and that is a stated limit rather than a surprise.
 */

const log = createLogger({ level: "error", console: false });
const box = {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(`enc:${plain}`, "utf8"),
    decryptString: (encrypted: Buffer) => encrypted.toString("utf8").replace(/^enc:/, "")
};

const meeting = "01a00000-0000-7000-8000-00000000aaaa";
const recipe = "01a00000-0000-7000-8000-00000000bbbb";

let dir: string;
let session: Session;
let store: LocalStore;
let documents: LocalDocuments;
let origin: LocalOrigin;
let running: RunningOrigin;
let upstream: Server;

beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "note-search-"));
    mkdirSync(join(dir, "bundled"), { recursive: true });
    writeFileSync(join(dir, "bundled", "index.html"), "<!doctype html>");

    // A server that exists but refuses the connection is not the same as no server; this one is
    // simply never reachable, which is what "offline" is from the proxy's point of view.
    upstream = createServer();
    session = new Session(join(dir, "session.json"), box, log);
    session.setServerUrl("http://127.0.0.1:1");

    const sealer = loadKey(box, session.storeKey(), (value) => session.rememberStoreKey(value))!;
    store = new LocalStore(join(dir, "store.sqlite"), sealer, log);
    documents = new LocalDocuments(store, log);

    // What a shell leaves behind after a session: one listing, holding both containers.
    store.put("/api/containers/01a0-root/children", {
        status: 200,
        contentType: "application/json",
        body: Buffer.from(
            JSON.stringify({
                items: [
                    {
                        id: meeting,
                        type: "document",
                        title: "Tuesday meeting",
                        icon: null,
                        updatedAt: "2026-08-18T10:00:00.000Z"
                    },
                    {
                        id: recipe,
                        type: "document",
                        title: "Bread",
                        icon: "wheat",
                        updatedAt: "2026-08-19T10:00:00.000Z"
                    }
                ]
            })
        )
    });

    // And one document this peer actually holds.
    const peer = new LoroDoc();
    peer.getText("content").insert(0, "We agreed to postpone the migration until the new hardware lands.");
    peer.commit();
    documents.apply(meeting, "content", peer.export({ mode: "snapshot" }));

    const shell = new ShellSource({ bundled: join(dir, "bundled"), cacheRoot: join(dir, "cache"), session, log });
    origin = new LocalOrigin({
        session,
        shell,
        log,
        store,
        search: new LocalSearch(store, documents, log)
    });
    running = await origin.start();
});

afterEach(async () => {
    await origin?.stop();
    store?.close();
    upstream?.close();
});

const find = async (query: string): Promise<{ status: number; offline: boolean; body: SearchAnswer }> => {
    const response = await fetch(`http://127.0.0.1:${running.port}/api/search?${query}`, {
        headers: { [launchHeader]: running.secret }
    });
    return {
        status: response.status,
        offline: response.headers.get(offlineHeader) === "1",
        body: (await response.json()) as SearchAnswer
    };
};

interface SearchAnswer {
    hits: { containerId: string; title: string; snippet: string; type: string }[];
    hasMore: boolean;
}

describe("searching with no server", () => {
    it("finds a container by its title", async () => {
        const answer = await find("q=bread");
        expect(answer.status).toBe(200);
        // Said out loud, so the shell can show that these came from this machine.
        expect(answer.offline).toBe(true);
        expect(answer.body.hits.map((hit) => hit.containerId)).toEqual([recipe]);
    });

    it("finds a document by words inside it, and shows where they were", async () => {
        const answer = await find("q=hardware");
        expect(answer.body.hits.map((hit) => hit.containerId)).toEqual([meeting]);
        expect(answer.body.hits[0]?.snippet).toContain("<mark>hardware</mark>");
    });

    it("matches a prefix, so a search box works as it is typed into", async () => {
        expect((await find("q=migra")).body.hits.map((hit) => hit.containerId)).toEqual([meeting]);
    });

    /**
     * The stated limit. `Bread` is in the index because a listing named it; its text is not, because
     * this machine has never held that document. Finding it by title and not by content is the
     * difference between this and the server's index.
     */
    it("finds a container it has never opened by title alone", async () => {
        expect((await find("q=bread")).body.hits).toHaveLength(1);
        expect((await find("q=sourdough")).body.hits).toHaveLength(0);
    });

    it("answers an empty query with the most recent, like the server does", async () => {
        const answer = await find("q=&limit=10");
        expect(answer.body.hits.map((hit) => hit.containerId)).toEqual([recipe, meeting]);
    });

    it("narrows by type", async () => {
        expect((await find("q=bread&type=document")).body.hits).toHaveLength(1);
        expect((await find("q=bread&type=file")).body.hits).toHaveLength(0);
    });

    /**
     * A search box takes whatever somebody types, and FTS5's query language is full of characters
     * people use in sentences. Every term is quoted, so a stray quote is a search rather than a
     * syntax error — and certainly not an injection.
     */
    it("takes punctuation as words rather than as syntax", async () => {
        for (const query of ['q="', "q=don't", "q=a OR b", "q=*", "q=NEAR(x y)"]) {
            const answer = await find(query);
            expect(answer.status, query).toBe(200);
        }
    });

    it("pages, and says when there is more", async () => {
        const first = await find("q=&limit=1");
        expect(first.body.hits).toHaveLength(1);
        expect(first.body.hasMore).toBe(true);

        const second = await find("q=&limit=1&offset=1");
        expect(second.body.hits[0]?.containerId).not.toBe(first.body.hits[0]?.containerId);
        expect(second.body.hasMore).toBe(false);
    });
});
