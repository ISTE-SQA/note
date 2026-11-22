import { createServer, type Server } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LoroDoc } from "loro-crdt";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import { LocalOrigin, launchHeader, type RunningOrigin } from "../src/origin.js";
import { offlineHeader } from "../src/origin/headers.js";
import { Session } from "../src/session.js";
import { ShellSource } from "../src/shell-source.js";
import { loadKey } from "../src/store/crypto.js";
import { LocalDatabase } from "../src/store/database.js";
import { Projection } from "../src/store/projection.js";
import { excerptTypesIn, LocalSearch } from "../src/store/search.js";
import { LocalStore } from "../src/store/store.js";
import { LocalDocuments } from "../src/sync/documents.js";
import { tempDir } from "./harness/tmp.js";

/**
 * Finding something with no server (ADR 0041).
 *
 * The index is fed from two places and it matters which: the containers the copy has seen — mostly
 * from listings, not from fetching each one — and the text of the documents this peer holds. A
 * container whose text lives somewhere this machine has never been is findable by its **title** and
 * no further, and that is a stated limit rather than a surprise.
 *
 * What ADR 0041 changed is the rest of it. This used to be SQLite FTS5 in a `:memory:` database,
 * rebuilt on the first search of every launch, unable to answer a subtree filter or a date range at
 * all. It is Postgres now, over a projection that survives a launch — so the assertions below are
 * about a search that answers the *same questions as the server's*, with the same ranking.
 */

const log = createLogger({ level: "error", console: false });
const box = {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(`enc:${plain}`, "utf8"),
    decryptString: (encrypted: Buffer) => encrypted.toString("utf8").replace(/^enc:/, "")
};

const root = "01a00000-0000-7000-8000-0000000000ff";
const folder = "01a00000-0000-7000-8000-00000000cccc";
const meeting = "01a00000-0000-7000-8000-00000000aaaa";
const recipe = "01a00000-0000-7000-8000-00000000bbbb";
const postponed = "01a00000-0000-7000-8000-00000000dddd";
const standup = "01a00000-0000-7000-8000-00000000eeee";

/** One listing, as a shell leaves behind after a session, plus the folder that holds part of it. */
function listing(): Buffer {
    return Buffer.from(
        JSON.stringify({
            items: [
                {
                    id: folder,
                    parentId: root,
                    type: "directory",
                    title: "Kitchen",
                    icon: null,
                    updatedAt: "2026-08-17T10:00:00.000Z"
                },
                {
                    id: meeting,
                    parentId: root,
                    type: "document",
                    title: "Tuesday meeting",
                    icon: null,
                    updatedAt: "2026-08-18T10:00:00.000Z"
                },
                {
                    id: postponed,
                    parentId: root,
                    type: "directory",
                    title: "Postpone list",
                    icon: null,
                    updatedAt: "2026-08-10T10:00:00.000Z"
                },
                {
                    id: standup,
                    parentId: root,
                    type: "file",
                    title: "standup-notes.md",
                    icon: null,
                    updatedAt: "2026-08-10T10:00:00.000Z"
                },
                {
                    id: recipe,
                    parentId: folder,
                    type: "document",
                    title: "Bread",
                    icon: "wheat",
                    updatedAt: "2026-08-19T10:00:00.000Z"
                }
            ]
        })
    );
}

let dir: string;
let session: Session;
let store: LocalStore;
let database: LocalDatabase;
let documents: LocalDocuments;
let origin: LocalOrigin;
let running: RunningOrigin;
let upstream: Server;

beforeAll(async () => {
    dir = tempDir("note-search-");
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
    store.put("/api/containers/01a0-root/children", {
        status: 200,
        contentType: "application/json",
        body: listing()
    });

    // And one document this peer actually holds.
    const peer = new LoroDoc();
    peer.getText("content").insert(
        0,
        "We agreed to postpone the migration until the new hardware lands. Postpone the review; postpone the launch."
    );
    peer.commit();
    documents.apply(meeting, "content", peer.export({ mode: "snapshot" }));

    database = new LocalDatabase(dir, sealer, log);
    await database.open();
    const projection = new Projection(database, store, documents, log);
    documents.onChanged((containerId) => projection.touched(containerId));
    await projection.rebuild();

    const shell = new ShellSource({ bundled: join(dir, "bundled"), cacheRoot: join(dir, "cache"), session, log });
    origin = new LocalOrigin({
        session,
        shell,
        log,
        store,
        search: new LocalSearch(database),
        projection
    });
    running = await origin.start();
});

afterAll(async () => {
    await origin?.stop();
    await database?.close();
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
    hits: {
        containerId: string;
        title: string;
        snippet: string;
        type: string;
        rank: number;
        path: { id: string; title: string; type: string }[];
    }[];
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

    /**
     * Prefixes, and the fact that they are the **platform's** prefixes.
     *
     * ADR 0041 gave this up once: FTS5 had a trailing `*`, `simple` matches whole tokens, and offline
     * being quietly the more forgiving of the two was worse than losing the leniency. The platform has
     * since put prefixing back on purpose — for the word the caret is in — and this test is the half of
     * that decision that keeps the two indexes saying the same thing.
     *
     * `parseSearchWords` is what makes it the same: it is the shared decision about which word is
     * still being typed, and the tests for the rules themselves are in `@note/search-sql`.
     */
    it("matches the word still being typed as a prefix, exactly as the server does", async () => {
        expect((await find("q=migration")).body.hits.map((hit) => hit.containerId)).toEqual([meeting]);
        expect((await find("q=migra")).body.hits.map((hit) => hit.containerId)).toEqual([meeting]);
    });

    /**
     * **A name ranks above a body**, however often the body says it — the server's order, out of
     * `@note/search-sql`'s `nameTierSql`. The meeting says "postpone" three times, which by `ts_rank_cd`
     * alone (1.2) outranks a folder whose name is the word (1.0).
     */
    it("puts a container named by the query above a body that repeats it", async () => {
        expect((await find("q=postpone")).body.hits.map((hit) => hit.containerId)).toEqual([postponed, meeting]);
    });

    /**
     * **Unless the title is not a name** (`titleIsExcerpt`): a chat message titled with its first line
     * is ranked as the text it is, the server's rule from the same catalogue. Folders stand in for one
     * here, which is enough to see the name tier step aside and the body decide.
     */
    it("ranks a title that is an excerpt of the text as text, not as a name", async () => {
        const search = new LocalSearch(database, () => ["directory"]);
        const { hits } = await search.search({ q: "postpone", type: [], limit: 10, offset: 0 });
        expect(hits.map((hit) => hit.containerId)).toEqual([meeting, postponed]);
    });

    it("reads which types those are out of the type listing this machine holds", () => {
        const held = {
            body: Buffer.from(
                JSON.stringify([{ type: "document" }, { type: "rocketchat-message", titleIsExcerpt: true }])
            )
        };
        expect(excerptTypesIn(held)).toEqual(["rocketchat-message"]);
        expect(excerptTypesIn(undefined)).toEqual([]);
        expect(excerptTypesIn({ body: Buffer.from("not json") })).toEqual([]);
    });

    it("finds a file by a run of characters in its name, which the tokeniser keeps whole", async () => {
        expect((await find("q=notes")).body.hits.map((hit) => hit.containerId)).toEqual([standup]);
    });

    /**
     * The **spelling correction**, and the fact that it is here at all (ADR 0066).
     *
     * `pg_trgm` is compiled into PGlite at construction rather than created in SQL, so this test is
     * also the one that proves the offline database has the extension: without it the query raises
     * `function word_similarity does not exist` rather than returning nothing, and the test would say
     * so loudly instead of quietly passing on an empty list.
     */
    it("corrects a typo in a title, exactly as the server does", async () => {
        // The **title**, and only the title: a trigram index over every body this machine holds would
        // be a large index over text nobody is correcting the spelling of. `Tuesday meeting`.
        expect((await find("q=meetnig")).body.hits.map((hit) => hit.containerId)).toEqual([meeting]);
        // `migration` is in that document's body, so a typo of it is not something to correct — the
        // body is matched by the text query or not at all.
        expect((await find("q=migratoin")).body.hits).toHaveLength(0);
    });

    it("does not correct what it cannot correct", async () => {
        // Nonsense is nonsense: the threshold is measured, not hopeful.
        expect((await find("q=zzzzqqqq")).body.hits).toHaveLength(0);
        // And a query too short to tell a typo from a prefix is not guessed at.
        expect((await find("q=xqz")).body.hits).toHaveLength(0);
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

    it("answers an empty query with nothing, like the server does", async () => {
        // Neither words nor filters is not a question. The server refuses it because answering would
        // be its most expensive query; this refuses it because the answer would be just as wrong.
        expect((await find("q=&limit=10")).body.hits).toHaveLength(0);
    });

    it("answers an empty query that carries a filter with the most recent", async () => {
        const answer = await find("q=&type=document&limit=10");
        expect(answer.body.hits.map((hit) => hit.containerId)).toEqual([recipe, meeting]);
    });

    it("narrows by type", async () => {
        expect((await find("q=bread&type=document")).body.hits).toHaveLength(1);
        expect((await find("q=bread&type=file")).body.hits).toHaveLength(0);
    });

    /**
     * The question ADR 0041 declined outright, and the whole of what the container search panel asks
     * (ADR 0059). A filter silently ignored would make the results look like a smaller answer rather
     * than a different question, which is why the panel refused to run at all offline until now.
     */
    it("searches inside one container, and nowhere else", async () => {
        const inside = await find(`q=&type=document&container=${folder}`);
        expect(inside.body.hits.map((hit) => hit.containerId)).toEqual([recipe]);

        // The scope includes itself, so a folder's own name is findable from inside it.
        expect((await find(`q=kitchen&container=${folder}`)).body.hits.map((hit) => hit.containerId)).toEqual([folder]);

        // And a scope that names nothing this machine holds matches nothing, rather than everything.
        expect((await find("q=bread&container=01a00000-0000-7000-8000-000000000001")).body.hits).toHaveLength(0);
    });

    it("narrows by date, which it could not before either", async () => {
        expect((await find("q=&type=document&from=2026-08-19T00:00:00.000Z")).body.hits).toHaveLength(1);
        expect((await find("q=&type=document&to=2026-08-18T23:00:00.000Z")).body.hits).toHaveLength(1);
        expect((await find("q=&type=document&from=2027-01-01T00:00:00.000Z")).body.hits).toHaveLength(0);
    });

    /**
     * A path, which the old index answered as `[]` because it had no tree to walk. It is as much of
     * the ancestry as this machine holds — shorter than the server's when the copy is smaller, and
     * never wrong.
     */
    it("says where a hit sits, as far as the copy knows", async () => {
        const answer = await find("q=bread");
        expect(answer.body.hits[0]?.path.map((entry) => entry.title)).toEqual(["Kitchen"]);
    });

    /**
     * A search box takes whatever somebody types, and every one of these is a character with meaning
     * in some query language. `websearch_to_tsquery` is the one that takes them as a *search* —
     * which is the reason the server uses it too, and they must not disagree about that either.
     */
    it("takes punctuation as words rather than as syntax", async () => {
        for (const query of ['q="', "q=don't", "q=a OR b", "q=*", "q=NEAR(x y)", "q=-", "q=<script>"]) {
            const answer = await find(query);
            expect(answer.status, query).toBe(200);
        }
    });

    it("pages, and says when there is more", async () => {
        const first = await find("q=&type=document&limit=1");
        expect(first.body.hits).toHaveLength(1);
        expect(first.body.hasMore).toBe(true);

        const second = await find("q=&type=document&limit=1&offset=1");
        expect(second.body.hits[0]?.containerId).not.toBe(first.body.hits[0]?.containerId);
        expect(second.body.hasMore).toBe(false);
    });

    /** Text arriving after the listing must reach the row the listing made, rather than replacing it. */
    it("finds a container by its name and the folder it is in, exactly as the server does", async () => {
        expect((await find("q=kitchen%20bread")).body.hits.map((hit) => hit.containerId)).toEqual([recipe]);
        // And a folder's name alone is the folder, not everything inside it.
        expect((await find("q=kitchen")).body.hits.map((hit) => hit.containerId)).toEqual([folder]);
    });

    it("indexes a document whose text arrives later", async () => {
        expect((await find("q=sourdough")).body.hits).toHaveLength(0);

        const peer = new LoroDoc();
        peer.getText("content").insert(0, "A sourdough starter wants feeding twice a day.");
        peer.commit();
        documents.apply(recipe, "content", peer.export({ mode: "snapshot" }));
        // The projection writes on a debounce of its own; this is the same wait a person's next
        // keystroke would be.
        await new Promise((resolve) => setTimeout(resolve, 1200));

        const answer = await find("q=sourdough");
        expect(answer.body.hits.map((hit) => hit.containerId)).toEqual([recipe]);
        // And the title the listing gave it is still there beside the text that arrived after.
        expect(answer.body.hits[0]?.title).toBe("Bread");
    });
});

/**
 * The point of the whole phase: an index that is **alive at launch**.
 *
 * Under ADR 0041 this was impossible in principle — the index lived in a `:memory:` SQLite database
 * built on the first search of every launch, because an FTS index over sealed values is not an index.
 * The database is a directory of sealed blocks now (ADR 0041), so the second launch opens it rather
 * than rebuilding.
 */
describe("across a restart", () => {
    it("comes back from the disk, with no harvest", async () => {
        const restartDir = tempDir("note-search-restart-");
        const restartSession = new Session(join(restartDir, "session.json"), box, log);
        const sealer = loadKey(box, restartSession.storeKey(), (value) => restartSession.rememberStoreKey(value))!;
        const restartStore = new LocalStore(join(restartDir, "store.sqlite"), sealer, log);
        const restartDocuments = new LocalDocuments(restartStore, log);
        restartStore.put("/api/containers/01a0-root/children", {
            status: 200,
            contentType: "application/json",
            body: listing()
        });

        const first = new LocalDatabase(restartDir, sealer, log);
        expect((await first.open()).loaded).toBe(false);
        await new Projection(first, restartStore, restartDocuments, log).rebuild();
        await first.close();

        // A second launch: the database opens, and what is in it is what the first one harvested.
        const second = new LocalDatabase(restartDir, sealer, log);
        expect((await second.open()).loaded).toBe(true);
        const search = new LocalSearch(second);
        // Nothing has run a harvest in this process — the rows came off the disk.
        expect((await search.search({ q: "bread", type: [], limit: 10, offset: 0 })).hits).toHaveLength(1);
        await second.close();

        restartStore.close();
    });

    /**
     * A copy written before paths were searchable: its vector has no path in it and nothing has filled
     * the column. Opening it once rebuilds both, and a second open leaves them alone.
     */
    it("fills the paths of a copy that predates them, once", async () => {
        const upgradeDir = tempDir("note-search-upgrade-");
        const upgradeSession = new Session(join(upgradeDir, "session.json"), box, log);
        const sealer = loadKey(box, upgradeSession.storeKey(), (value) => upgradeSession.rememberStoreKey(value))!;
        const upgradeStore = new LocalStore(join(upgradeDir, "store.sqlite"), sealer, log);
        upgradeStore.put("/api/containers/01a0-root/children", {
            status: 200,
            contentType: "application/json",
            body: listing()
        });

        const first = new LocalDatabase(upgradeDir, sealer, log);
        await first.open();
        await new Projection(first, upgradeStore, new LocalDocuments(upgradeStore, log), log).rebuild();
        // What an older copy looks like: no paths, and no record of the vector having been rebuilt.
        await first.write("update search_document set path = ''");
        await first.write("delete from meta where key = 'search_vector'");
        await first.close();

        const second = new LocalDatabase(upgradeDir, sealer, log);
        await second.open();
        const found = await new LocalSearch(second).search({ q: "kitchen bread", type: [], limit: 10, offset: 0 });
        expect(found.hits.map((hit) => hit.containerId)).toEqual([recipe]);
        await second.close();

        upgradeStore.close();
    });

    /**
     * The launch does not wait for this, so the first search may arrive before the database is up.
     *
     * Opening is about half a second from the disk and over a second cold — time a window should not
     * spend not existing. The queries wait instead, which only works if a search issued during the
     * boot queues rather than throwing.
     */
    it("answers a search that arrives while it is still opening", async () => {
        const raceDir = tempDir("note-search-race-");
        const raceSession = new Session(join(raceDir, "session.json"), box, log);
        const sealer = loadKey(box, raceSession.storeKey(), (value) => raceSession.rememberStoreKey(value))!;
        const database = new LocalDatabase(raceDir, sealer, log);
        const search = new LocalSearch(database);

        // Started, deliberately not awaited — exactly what `main.ts` does.
        const opening = database.open();
        const answer = await search.search({ q: "anything", type: [], limit: 10, offset: 0 });
        expect(answer.hits).toEqual([]);
        await opening;
        await database.close();
    });

    it("starts again rather than guessing when what is on disk will not open", async () => {
        const brokenDir = tempDir("note-search-broken-");
        const brokenSession = new Session(join(brokenDir, "session.json"), box, log);
        const sealer = loadKey(box, brokenSession.storeKey(), (value) => brokenSession.rememberStoreKey(value))!;
        // A datadir written by another key, or half-finished: `PG_VERSION` is there and unreadable.
        mkdirSync(join(brokenDir, "index.pgdata"), { recursive: true });
        writeFileSync(join(brokenDir, "index.pgdata", "PG_VERSION"), Buffer.from("this is not a database"));

        const database = new LocalDatabase(brokenDir, sealer, log);
        expect((await database.open()).loaded).toBe(false);
        // And it is usable, which is the whole point of not treating this as an error.
        const search = new LocalSearch(database);
        expect((await search.search({ q: "anything", type: [], limit: 10, offset: 0 })).hits).toEqual([]);
        await database.close();
    });
});
