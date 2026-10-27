import { sql } from "drizzle-orm";
import { LoroDoc } from "loro-crdt";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import { loadConfig, type Config } from "../src/config.js";
import { AclService } from "../src/containers/acl.js";
import type { ContainerService } from "../src/containers/service.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { blobReferences, blobs, containers, identities, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";

/**
 * Full-text search (Note.md §3.6, D6): the index a settled CRDT produces, and the query that filters
 * it by permission. Containers are inserted directly rather than created through
 * {@link ContainerService}, exactly as the projection suite does — the `document` type comes from a
 * plugin, and installing one would make these tests about the registry instead.
 *
 * Every fixture body carries {@link nonce}, a word that exists nowhere else in the database, so a
 * query for it returns this run's rows and nothing another suite left behind. It is letters only
 * because the `simple` configuration splits on punctuation and would tokenise a timestamp oddly.
 *
 * ### Random, and not the clock's digits
 *
 * It was `String(Date.now())` mapped through an alphabet, which is unique and **not distinct**: two
 * runs an hour apart differ in one or two characters, so this suite's own spelling correction reaches
 * the previous run's word. That only matters if the previous run left anything behind, and a run that
 * is interrupted does — `afterAll` never happens. Found with five orphaned `search-…` owners in the
 * development database, one of them holding `Folder bhihjjhefiehdquokka`, `Fox` and `Silver`: a
 * `type=document` query for this run's nonce returned that run's fixtures, and the failure read as a
 * parallelism flake because it needs a leftover to appear at all.
 *
 * Random over a thirteen-letter alphabet, so two runs cannot resemble each other by construction
 * rather than by nobody having been interrupted lately.
 */
const word = (alphabet: string): string =>
    Array.from({ length: 13 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join("");

const prefix = `search-${Date.now()}`;
const nonce = word("abcdefghijklm");
/**
 * A second nonce, for the one test that is about **similarity** rather than about matching.
 *
 * It has to be unique in a database several suites share, and it must not resemble `nonce` — half the
 * titles in this file contain that, and a trigram search for a typo of it would find all of them. A
 * disjoint alphabet, so the two share their length and not one trigram.
 */
const spellNonce = word("nopqrstuvwxyz");
const password = "test-password-not-secret";

let config: Config;
let app: App;
let db: Database;
let close: () => Promise<void>;
let acl: AclService;
let containerService: ContainerService;

const owner = { id: uuidv7(), email: `${prefix}-owner@example.test`, token: "" };
const friend = { id: uuidv7(), email: `${prefix}-friend@example.test`, token: "" };
const stranger = { id: uuidv7(), email: `${prefix}-stranger@example.test`, token: "" };
let rootId = "";
let sortKey = 0;

async function createUser(user: { id: string; email: string }): Promise<void> {
    await db.insert(users).values({
        id: user.id,
        email: user.email,
        displayName: user.email,
        role: "member",
        passwordHash: await hashPassword(password)
    });
    await db.insert(identities).values({ id: uuidv7(), userId: user.id, provider: "local", subject: user.id });
}

async function login(user: { email: string }): Promise<string> {
    const response = await app.server.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { email: user.email, password }
    });
    expect(response.statusCode).toBe(200);
    return response.json().accessToken as string;
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

async function newContainer(type: string, title: string, parentId?: string): Promise<string> {
    const id = uuidv7();
    sortKey += 1;
    await db.insert(containers).values({
        id,
        type,
        pluginId: type === "document" ? "dev.note.document" : "note.core",
        parentId: parentId ?? rootId,
        rootId,
        sortKey: `a${sortKey}`,
        title,
        ownerId: owner.id
    });
    return id;
}

/** A browser's copy of a document: one Loro text container named `content` (ADR 0001). */
function documentPeer(peer: number): { doc: LoroDoc; write: (source: string) => Uint8Array } {
    const doc = new LoroDoc();
    doc.setPeerId(peer);
    return {
        doc,
        write(source: string) {
            const before = doc.oplogVersion();
            const text = doc.getText("content");
            text.delete(0, text.length);
            text.insert(0, source);
            doc.commit();
            return doc.export({ mode: "update", from: before });
        }
    };
}

/**
 * Writes a document's source the way a client would, then indexes it synchronously. The debounced
 * path — settle, job, index — is what the first test exercises; everything after it is about the
 * query, and going through the queue for each fixture would only add a delay per document.
 */
async function writeDocument(containerId: string, peer: number, source: string): Promise<void> {
    await app.server.crdtService.applyUpdate(containerId, "content", documentPeer(peer).write(source), `peer-${peer}`);
    await app.server.searchService.index(containerId);
}

interface Hit {
    containerId: string;
    type: string;
    title: string;
    snippet: string;
    path: { id: string; title: string }[];
    updatedAt: string;
    createdAt: string;
}

async function search(token: string, query: string): Promise<{ hits: Hit[]; hasMore: boolean }> {
    const response = await app.server.inject({ method: "GET", url: `/api/search?${query}`, headers: auth(token) });
    expect(response.statusCode).toBe(200);
    return response.json();
}

const idsOf = (hits: Hit[]) => hits.map((hit) => hit.containerId);

beforeAll(async () => {
    config = loadConfig({
        ...process.env,
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        AUTH_SECRET: "test-secret-that-is-long-enough-for-the-checks",
        // Nothing listens here, so `BullJobs.connect` falls back to in-process jobs: the queue is
        // then exact for `idle()`, and a test can never leave a job behind in the dev instance's
        // Redis for a real worker to pick up later.
        REDIS_URL: "redis://127.0.0.1:6399",
        DATABASE_URL: process.env.DATABASE_URL ?? "postgres://note:note@127.0.0.1:5432/note"
    } as NodeJS.ProcessEnv);

    const owned = createDatabase(config);
    db = owned.db;
    close = owned.close;
    app = await buildApp(config, { db });
    acl = new AclService(db);
    containerService = app.server.containerService;

    for (const user of [owner, friend, stranger]) {
        await createUser(user);
    }
    owner.token = await login(owner);
    friend.token = await login(friend);
    stranger.token = await login(stranger);
    rootId = (await containerService.ensureUserRoot(owner.id)).id;
});

afterAll(async () => {
    if (db) {
        const ids = sql`(select id from "user" where email like ${`${prefix}%`})`;
        await db.execute(
            sql`delete from crdt_update where container_id in (select id from container where owner_id in ${ids})`
        );
        await db.execute(
            sql`delete from crdt_snapshot where container_id in (select id from container where owner_id in ${ids})`
        );
        // search_document, container_reference, blob_reference and acl_grant cascade from the
        // container; the blob itself is this suite's own row and is named the same way.
        await db.execute(sql`delete from container where owner_id in ${ids}`);
        await db.execute(
            sql`delete from blob where storage_key like ${"test/%"} and refcount = 1 and status = 'ready' and extracted_text like ${`${nonce}%`}`
        );
        await db.execute(sql`delete from session where user_id in ${ids}`);
        await db.execute(sql`delete from identity where user_id in ${ids}`);
        await db.execute(sql`delete from "user" where email like ${`${prefix}%`}`);
    }
    await app?.close();
    await close?.();
});

describe("indexing", () => {
    it("makes a document findable once its CRDT settles, with nobody asking", async () => {
        // The whole chain, unprompted: settle hook → debounced `index` job → row → query.
        const containerId = await newContainer("document", "Settled note");
        const peer = documentPeer(401);
        await app.server.crdtService.applyUpdate(
            containerId,
            "content",
            peer.write(`# Settled\n\n${nonce} platypus`),
            "peer-401"
        );
        await app.server.crdtService.settleNow(containerId, "content");
        await app.server.jobs.idle();

        const { hits } = await search(owner.token, `q=${nonce}+platypus`);
        expect(idsOf(hits)).toContain(containerId);
    });

    /**
     * The regression this suite did not have (2026-08-19). `SearchService.body` tested
     * `type === "document"`, and six container types declare `document@1` — a mirrored mail message,
     * a wiki page, a RocketChat message and both kinds of draft. All of them were indexed by title
     * alone, which is why `docs/STATUS.md` could claim a mail body was findable the moment it landed
     * while it never was. Nothing in here named a mirrored type, so nothing caught it.
     *
     * `mail-message` is the fixture because it is the one users notice first. It comes from a plugin,
     * so the assertion is skipped rather than silently passed where that plugin is not installed —
     * a green test proving nothing is worse than an honest gap.
     */
    it("indexes the body of every `document@1` type, not only `document`", async ({ skip }) => {
        const descriptor = (await app.server.containerTypes.ready()).get("mail-message");
        if (descriptor?.crdtSchema !== "document@1") {
            skip("the mail plugin is not installed in this database, so there is no mirrored type to index");
        }

        const containerId = await newContainer("mail-message", "Re: the quarterly numbers");
        await writeDocument(containerId, 419, `Hello,\n\nthe ${nonce}narwhal figures are attached.`);

        const { hits } = await search(owner.token, `q=${nonce}narwhal`);
        expect(idsOf(hits)).toContain(containerId);
        expect(hits.find((hit) => hit.containerId === containerId)!.type).toBe("mail-message");
    });

    it("ranks a chat message titled with its first line as text, below a thing of that name", async ({ skip }) => {
        const descriptor = (await app.server.containerTypes.ready()).get("rocketchat-message");
        if (!descriptor?.titleIsExcerpt) {
            skip("the RocketChat plugin is not installed in this database, so there is no message type");
        }

        // "Alice, can you check…" is a body that mentions Alice. Ranked as a name it started with the
        // query and said it twice, and came out above the room called Alice however old it was.
        const word = `${nonce}alice`;
        const room = await newContainer("directory", `${word} Example`);
        await app.server.searchService.index(room);
        const message = await newContainer("rocketchat-message", `${word}, can you check the deploy?`);
        await writeDocument(message, 420, `${word}, can you check the deploy?`);

        const order = idsOf((await search(owner.token, `q=${word}`)).hits);
        expect(order).toEqual([room, message]);
    });

    it("indexes a title even for a type whose body the server cannot read", async () => {
        const containerId = await newContainer("directory", `Folder ${nonce}pine`);
        await app.server.searchService.index(containerId);

        const { hits } = await search(owner.token, `q=${nonce}pine`);
        expect(idsOf(hits)).toEqual([containerId]);
        expect(hits[0]!.type).toBe("directory");
    });

    /**
     * A rename settles no CRDT, so until Milestone 5 gave `ContainerService` a listener list this was
     * only true at the next bounded sweep — the sync hub had already claimed the single callback slot.
     * Nothing here asks the index to do anything: the rename goes through the ordinary route.
     */
    it("makes a renamed container matchable by its new title, with nobody asking", async () => {
        const containerId = await newContainer("directory", "Before");
        await app.server.searchService.index(containerId);

        const renamed = await app.server.inject({
            method: "PATCH",
            url: `/api/containers/${containerId}`,
            headers: auth(owner.token),
            payload: { title: `Folder ${nonce}quokka` }
        });
        expect(renamed.statusCode).toBe(200);
        await app.server.jobs.idle();

        const { hits } = await search(owner.token, `q=${nonce}quokka`);
        expect(idsOf(hits)).toEqual([containerId]);
    });

    /**
     * A folder somebody just made, findable, with nobody asking (2026-08-19).
     *
     * `SearchService.start` listened for `updated`, `moved` and `restored` and not for `created`, so
     * nothing announced a new container at all: no CRDT settles when a directory is made, and its
     * title is the whole of what would be indexed. It became findable when the bounded sweep reached
     * it — which rides on somebody else's edit, so it was immediate on a busy instance and indefinite
     * on a quiet one. It surfaced as an end-to-end test failing about one full run in nine, because
     * typing a path in the container picker is a search at every segment.
     *
     * Created through {@link ContainerService} rather than inserted, because the listener it fires is
     * the thing under test.
     */
    it("makes a container findable as soon as it is created, with nobody asking", async () => {
        // The app's own service, not this file's: the listener `SearchService.start` subscribed to
        // belongs to that instance, and a second `ContainerService` over the same database notifies
        // nobody.
        const created = await app.server.containerService.create(owner.id, {
            type: "directory",
            parentId: rootId,
            title: `Folder ${nonce} coypu`,
            icon: null,
            config: null,
            linkTo: null
        });
        await app.server.jobs.idle();

        const { hits } = await search(owner.token, `q=${nonce}+coypu`);
        expect(idsOf(hits)).toEqual([created.id]);
    });

    it("indexes a file container's extracted text, found through its content blob", async () => {
        const containerId = await newContainer("file", "Scan.pdf");
        const blobId = uuidv7();
        await db.insert(blobs).values({
            id: blobId,
            sha256: `${blobId.replaceAll("-", "")}${blobId.replaceAll("-", "")}`.slice(0, 64),
            size: 1,
            contentType: "application/pdf",
            storageKey: `test/${blobId}`,
            status: "ready",
            extractionStatus: "ready",
            extractedText: `${nonce} axolotl in a scanned page`,
            refcount: 1
        });
        await db.insert(blobReferences).values({ id: uuidv7(), blobId, containerId, role: "content" });
        await app.server.searchService.index(containerId);

        const { hits } = await search(owner.token, `q=${nonce}+axolotl`);
        expect(idsOf(hits)).toEqual([containerId]);
    });

    it("drops a container from the index once it is in the trash", async () => {
        const containerId = await newContainer("document", "Doomed");
        await writeDocument(containerId, 402, `${nonce} marmoset`);
        expect(idsOf((await search(owner.token, `q=${nonce}+marmoset`)).hits)).toEqual([containerId]);

        await db.execute(sql`update container set deleted_at = now() where id = ${containerId}::uuid`);
        await app.server.searchService.index(containerId);
        /**
         * Not `toEqual([])` any more, and the reason is worth writing down rather than editing away.
         *
         * With nothing left matching the text, the spelling correction runs (ADR 0066) — and this
         * file's nonce is a thirteen-character string that other tests here put in *titles*, so
         * `<nonce> marmoset` is genuinely similar to `Folder <nonce> coypu` and it is offered. That is
         * the feature working: nothing matched, here is the closest thing.
         *
         * What this test is about is unchanged and is still asserted exactly: a container in the trash
         * is not in the answer, by either route. The correction runs over the same rows with the same
         * `deleted_at is null`, so it cannot be a way back in.
         */
        const after = await search(owner.token, `q=${nonce}+marmoset`);
        expect(idsOf(after.hits)).not.toContain(containerId);
    });

    /**
     * The sweep calls a row stale while `sd.updated_at < c.updated_at`, so the row has to carry the
     * container's instant exactly. Through a `Date` it lost the microseconds a `now()` leaves, and
     * every such container was stale again the moment it was indexed — for ever.
     */
    it("stamps the row with the container's updated_at to the microsecond", async () => {
        const containerId = await newContainer("document", "Precise");
        await writeDocument(containerId, 403, `${nonce} quokka`);
        await db.execute(
            sql`update container set updated_at = '2026-10-27 12:00:00.123456+00' where id = ${containerId}::uuid`
        );
        await app.server.searchService.index(containerId);

        const [row] = await db.execute<{ stale: boolean }>(sql`
            select sd.updated_at < c.updated_at as stale
            from search_document sd join container c on c.id = sd.container_id
            where c.id = ${containerId}::uuid
        `);
        expect(row?.stale).toBe(false);
    });
});

describe("querying", () => {
    let fox = "";
    let silver = "";
    let folder = "";
    let nested = "";
    let misspelt = "";
    let exactName = "";
    let startsName = "";
    let insideName = "";
    let chatty = "";

    beforeAll(async () => {
        // One name per tier, and a body that says the word often enough to outrank all of them by
        // `ts_rank_cd` alone — which is what it did before a name became a tier (see `nameTierSql`).
        exactName = await newContainer("directory", `${nonce}.md`);
        startsName = await newContainer("directory", `${nonce} roadmap`);
        insideName = await newContainer("directory", `plan_${nonce}`);
        for (const id of [exactName, startsName, insideName]) {
            await app.server.searchService.index(id);
        }
        chatty = await newContainer("document", "Chatter");
        await writeDocument(chatty, 414, `${nonce} ${nonce} ${nonce} ${nonce} ${nonce}`);

        fox = await newContainer("document", "Fox");
        await writeDocument(fox, 411, `${nonce} the quick brown fox jumps over it`);

        silver = await newContainer("document", "Silver");
        await writeDocument(silver, 412, `${nonce} brown paper wrapped around a silver fox`);

        // A title nothing else in the database resembles, so a correction of it can only be this row.
        // The suites share one Postgres and `Fox` or `Nested` would be a coin toss (`vitest.config.ts`).
        misspelt = await newContainer("document", `Ravenous${spellNonce}`);
        // Indexed explicitly: it has no body to write, and without a write there is no settle to
        // schedule one — so whether it were findable at all would be up to the background sweep.
        await app.server.searchService.index(misspelt);

        folder = await newContainer("directory", "Project folder");
        nested = await newContainer("document", "Nested", folder);
        await writeDocument(nested, 413, `${nonce} deeply nested prose`);
        // Indexed explicitly, because whether it is indexed decides an assertion below and the
        // background sweep would otherwise decide it — reaching this row at some point during the
        // run, so the wordless subtree query returned one hit or two depending on the timing.
        await app.server.searchService.index(folder);
    });

    it("finds every document containing the word", async () => {
        const { hits } = await search(owner.token, `q=${nonce}`);
        expect(idsOf(hits)).toEqual(expect.arrayContaining([fox, silver, nested]));
    });

    it("ranks a name above any body, and an exact name above a prefix above the rest", async () => {
        const order = idsOf((await search(owner.token, `q=${nonce}`)).hits);
        const at = [exactName, startsName, insideName, chatty].map((id) => order.indexOf(id));
        expect(at.every((index) => index >= 0)).toBe(true);
        expect(at).toEqual([...at].sort((a, b) => a - b));
    });

    it("finds a name by a run of characters inside it", async () => {
        // The middle of the nonce is no token and no prefix of one, so only the name match can answer.
        const order = idsOf((await search(owner.token, `q=${nonce.slice(3)}`)).hits);
        expect(order).toEqual(expect.arrayContaining([exactName, startsName, insideName]));
        expect(order).not.toContain(chatty);
    });

    it("honours a quoted phrase", async () => {
        // `websearch_to_tsquery` turns "brown fox" into an adjacency, which the silver fox fails.
        const { hits } = await search(owner.token, `q=${encodeURIComponent(`${nonce} "brown fox"`)}`);
        expect(idsOf(hits)).toEqual([fox]);
    });

    /**
     * **The word the caret is in matches as a prefix**, which is what makes a search box usable while
     * somebody is still typing into it. The configuration is `simple` — no stemming, whole tokens — so
     * without this the answer to the first six keystrokes of a seven-letter word is nothing at all.
     *
     * The rules for *which* word are `@note/search-sql`'s and are unit-tested there; what is worth a
     * database is that the SQL built from them matches the same rows, and that the older promises the
     * search panel makes about phrases and exclusions still hold (the tests above and below).
     */
    it("matches the word still being typed as a prefix", async () => {
        const whole = await search(owner.token, `q=${nonce}`);
        const partial = await search(owner.token, `q=${nonce.slice(0, nonce.length - 3)}`);
        expect(idsOf(partial.hits).sort()).toEqual(idsOf(whole.hits).sort());
    });

    it("does not prefix a word the reader finished", async () => {
        // Two words, and the first has to match whole: `deeply` is only in the nested document, so a
        // strict answer exists and the fallback below never runs.
        const { hits } = await search(owner.token, `q=${encodeURIComponent(`deeply nest`)}`);
        expect(idsOf(hits)).toEqual([nested]);
    });

    /**
     * **The spelling correction** (ADR 0066): trigram similarity against the title, and only where the
     * text query answered nothing at all.
     *
     * `Ravneous…` is a transposition of a title in this fixture and matches no text anywhere, so the
     * strict pass is empty and the correction is the only thing that can produce this row.
     */
    it("offers what the reader probably meant when nothing matches the text", async () => {
        const typo = `Ravneous${spellNonce}`;
        const { hits } = await search(owner.token, `q=${typo}`);
        expect(idsOf(hits)).toEqual([misspelt]);
    });

    it("does not correct a query that the text already answered", async () => {
        // The whole order: where an exact answer exists it is the answer, and no guess is made or
        // mixed in. `Ravenous…` spelled correctly matches the title exactly, and nothing else.
        const { hits } = await search(owner.token, `q=Ravenous${spellNonce}`);
        expect(idsOf(hits)).toEqual([misspelt]);
    });

    it("corrects nothing it cannot correct", async () => {
        // The threshold was measured against ~8 800 real titles rather than guessed: nonsense stays
        // nonsense, and a query too short to tell a typo from a prefix is not guessed at either.
        expect((await search(owner.token, "q=zzzzqqqqwwww")).hits).toEqual([]);
        expect((await search(owner.token, "q=xqz")).hits).toEqual([]);
    });

    it("does not let a correction quietly undo an exclusion", async () => {
        // A query that contradicts itself, so the text answer is empty and the correction is tempted.
        // Trigrams do not read `-`: they would compare it as a character and answer a different
        // question, at the exact moment nobody is in a position to notice.
        const { hits } = await search(owner.token, `q=${encodeURIComponent(`${nonce} -${nonce}`)}`);
        expect(idsOf(hits)).toEqual([]);
    });

    it("filters by container type", async () => {
        const { hits } = await search(owner.token, `q=${nonce}&type=directory`);
        expect(idsOf(hits)).not.toContain(fox);

        const documents = await search(owner.token, `q=${nonce}&type=document`);
        expect(idsOf(documents.hits)).toEqual(expect.arrayContaining([fox, silver, nested]));
    });

    it("filters by subtree, and the subtree is the container plus everything under it", async () => {
        const { hits } = await search(owner.token, `q=${nonce}&container=${folder}`);
        expect(idsOf(hits)).toEqual([nested]);

        // The root is the other shape of the same filter — a `root_id` comparison rather than a walk.
        const wholeRoot = await search(owner.token, `q=${nonce}&container=${rootId}`);
        expect(idsOf(wholeRoot.hits)).toEqual(expect.arrayContaining([fox, silver, nested]));
    });

    it("filters by date", async () => {
        const future = new Date(Date.now() + 86_400_000).toISOString();
        const { hits } = await search(owner.token, `q=${nonce}&from=${encodeURIComponent(future)}`);
        expect(hits).toEqual([]);
    });

    it("answers a filter with no words at all, newest first", async () => {
        // The start page's pills are a question on their own — "everything in this folder" — and there
        // is nothing to type for it. Ranking has nothing to rank by here, so it falls back to recency.
        // The folder itself is in the answer, and belongs there: the subtree filter is "this
        // container plus everything under it" (see the test above), and a title is indexed for every
        // type, so a directory is findable by name like anything else. Newest first, so the document
        // made inside it comes before it.
        const { hits } = await search(owner.token, `container=${folder}`);
        expect(idsOf(hits)).toEqual([nested, folder]);

        const typed = await search(owner.token, `q=&container=${rootId}&type=document`);
        expect(idsOf(typed.hits)).toEqual(expect.arrayContaining([fox, silver, nested]));
        expect(typed.hits.every((entry) => entry.type === "document")).toBe(true);
    });

    it("refuses to list the instance for an empty query with no filters", async () => {
        // Not an error, and not everything either: a blank box is not a question, and answering it
        // would be the most expensive query in the instance run on every empty keystroke.
        const { hits, hasMore } = await search(owner.token, "q=");
        expect(hits).toEqual([]);
        expect(hasMore).toBe(false);
    });

    it("returns the ancestor chain of each hit, root first", async () => {
        const { hits } = await search(owner.token, `q=${nonce}&container=${folder}`);
        expect(hits[0]!.path.map((step) => step.id)).toEqual([rootId, folder]);
    });

    it("pages, and says whether there is more", async () => {
        const first = await search(owner.token, `q=${nonce}&limit=1`);
        expect(first.hits).toHaveLength(1);
        expect(first.hasMore).toBe(true);

        const second = await search(owner.token, `q=${nonce}&limit=1&offset=1`);
        expect(second.hits).toHaveLength(1);
        expect(idsOf(second.hits)).not.toEqual(idsOf(first.hits));
    });

    it("refuses an anonymous caller", async () => {
        const response = await app.server.inject({ method: "GET", url: `/api/search?q=${nonce}` });
        expect(response.statusCode).toBe(401);
    });
});

describe("permission", () => {
    it("omits a hit the searcher may not read, and includes it once they may", async () => {
        const containerId = await newContainer("document", "Confidential");
        await writeDocument(containerId, 421, `${nonce} pangolin sightings`);

        // The one that matters: the row is in the index, the words match, and it is not a hit.
        expect((await search(stranger.token, `q=${nonce}+pangolin`)).hits).toEqual([]);
        expect(idsOf((await search(owner.token, `q=${nonce}+pangolin`)).hits)).toEqual([containerId]);

        await acl.replaceGrants(containerId, owner.id, [{ subjectType: "user", subjectId: friend.id, level: "view" }]);
        expect(idsOf((await search(friend.token, `q=${nonce}+pangolin`)).hits)).toEqual([containerId]);
    });

    it("resolves a whole candidate set in one walk, with the semantics of resolve()", async () => {
        // `AclService.filterReadable` is what the query above leans on, so its edges are checked here
        // rather than only through a result list: ownership, a grant, a container the grant does not
        // reach, and an id that names nothing at all.
        const area = await newContainer("directory", "Batch area");
        const granted = await newContainer("document", "Granted", area);
        const unrelated = await newContainer("document", "Unrelated");
        const missing = uuidv7();
        await acl.replaceGrants(area, owner.id, [{ subjectType: "user", subjectId: friend.id, level: "view" }]);

        const candidates = [area, granted, unrelated, missing];
        expect([...(await acl.filterReadable(friend.id, candidates))].sort()).toEqual([area, granted].sort());
        expect([...(await acl.filterReadable(owner.id, candidates))].sort()).toEqual([area, granted, unrelated].sort());
        expect(await acl.filterReadable(stranger.id, candidates)).toEqual(new Set());

        // And it agrees with the per-id walk it replaced, which is the property that matters.
        for (const candidate of candidates) {
            const resolved = (await acl.resolve(friend.id, candidate)) !== undefined;
            expect((await acl.filterReadable(friend.id, [candidate])).has(candidate)).toBe(resolved);
        }
    });
});

describe("snippets", () => {
    it("escapes the body before ts_headline puts its own markup in", async () => {
        const containerId = await newContainer("document", "Dangerous");
        await writeDocument(containerId, 431, `Before the tag <script>alert("xss")</script> ${nonce} narwhal after it`);

        const { hits } = await search(owner.token, `q=${nonce}+narwhal`);
        const snippet = hits.find((hit) => hit.containerId === containerId)!.snippet;
        expect(snippet).toContain("&lt;script&gt;");
        expect(snippet).not.toContain("<script");
        // The highlight itself survives, which is the only markup a client has to allow.
        expect(snippet).toContain("<mark>");
    });
});

/**
 * The names of the folders above a thing are part of how it is found: `test note` finds the note in
 * the folder called Test. Words are nonce-suffixed, because `simple` matches whole tokens and this
 * database is shared with every other suite.
 */
describe("paths", () => {
    const folderWord = `folder${nonce}`;
    const noteWord = `note${nonce}`;
    let folder: string;
    let note: string;
    let elsewhere: string;

    beforeAll(async () => {
        folder = await newContainer("directory", `${folderWord}`);
        note = await newContainer("directory", `${noteWord}`, folder);
        elsewhere = await newContainer("directory", `${noteWord} elsewhere`);
        for (const id of [folder, note, elsewhere]) {
            await app.server.searchService.index(id);
        }
    });

    it("finds a thing by its name and the folder it is in", async () => {
        const { hits } = await search(owner.token, `q=${encodeURIComponent(`${folderWord} ${noteWord}`)}`);
        expect(idsOf(hits)).toEqual([note]);
    });

    it("does not answer a folder's name with everything inside it", async () => {
        const { hits } = await search(owner.token, `q=${folderWord}`);
        expect(idsOf(hits)).toEqual([folder]);
    });

    it("ranks a match through the path above one in a body", async () => {
        const mentions = await newContainer("document", `Mentions ${prefix}`);
        await writeDocument(mentions, 71, `Both words: ${folderWord} and ${noteWord}.`);

        const { hits } = await search(owner.token, `q=${encodeURIComponent(`${folderWord} ${noteWord}`)}`);
        expect(idsOf(hits)).toEqual([note, mentions]);
    });

    it("follows a folder that is renamed, for everything inside it", async () => {
        const renamed = `renamed${nonce}`;
        const response = await app.server.inject({
            method: "PATCH",
            url: `/api/containers/${folder}`,
            headers: auth(owner.token),
            payload: { title: renamed }
        });
        expect(response.statusCode).toBe(200);
        await app.server.jobs.idle();

        const { hits } = await search(owner.token, `q=${encodeURIComponent(`${renamed} ${noteWord}`)}`);
        expect(idsOf(hits)).toEqual([note]);

        await app.server.inject({
            method: "PATCH",
            url: `/api/containers/${folder}`,
            headers: auth(owner.token),
            payload: { title: folderWord }
        });
        await app.server.jobs.idle();
    });

    it("does not find a shared thing by the names of folders that were not shared", async () => {
        await acl.replaceGrants(note, owner.id, [{ subjectType: "user", subjectId: stranger.id, level: "view" }]);

        // The exclusion is there to turn the spelling correction off (`fuzzyCandidate`), which would
        // otherwise find the note by its own name alone — a different answer, and no leak.
        const query = `q=${encodeURIComponent(`${folderWord} ${noteWord} -absent${nonce}`)}`;
        expect(idsOf((await search(owner.token, query)).hits)).toContain(note);
        expect(idsOf((await search(stranger.token, query)).hits)).not.toContain(note);
        const byName = await search(stranger.token, `q=${noteWord}`);
        expect(idsOf(byName.hits)).toContain(note);

        await acl.replaceGrants(note, owner.id, []);
    });
});

describe("breadcrumbs", () => {
    it("names only the ancestors the searcher can open", async () => {
        // The ordinary shape of sharing: one container out of the middle of somebody's tree. The
        // folders above it were never shared, and a folder's name is frequently the most telling
        // thing about what is in it.
        const outer = await newContainer("directory", `Outer${prefix}`);
        const inner = await newContainer("directory", `Inner${prefix}`, outer);
        const shared = await newContainer("document", `Shared${prefix}`, inner);
        await acl.replaceGrants(shared, owner.id, [{ subjectType: "user", subjectId: stranger.id, level: "view" }]);
        await app.server.searchService.index(shared);

        // The owner sees where it lives, all the way up.
        const mine = await search(owner.token, `q=Shared${prefix}`);
        const ownerHit = mine.hits.find((hit) => hit.containerId === shared);
        expect(ownerHit?.path.map((entry) => entry.title)).toEqual(["Home", `Outer${prefix}`, `Inner${prefix}`]);

        // The stranger finds the same container and is told nothing about the way to it.
        const theirs = await search(stranger.token, `q=Shared${prefix}`);
        const strangerHit = theirs.hits.find((hit) => hit.containerId === shared);
        expect(strangerHit).toBeDefined();
        expect(strangerHit!.path).toEqual([]);

        // And the ancestors really are closed to them, which is what makes the breadcrumb a leak.
        const probe = await app.server.inject({
            method: "GET",
            url: `/api/containers/${inner}`,
            headers: auth(stranger.token)
        });
        expect(probe.statusCode).toBe(404);

        await acl.replaceGrants(shared, owner.id, []);
    });

    it("keeps the part of the path that is readable when a folder is shared", async () => {
        const outer = await newContainer("directory", `Outward${prefix}`);
        const inner = await newContainer("directory", `Inward${prefix}`, outer);
        const leaf = await newContainer("document", `Leaf${prefix}`, inner);
        // Shared at the middle: the stranger can see `inner` and everything below it, not `outer`.
        await acl.replaceGrants(inner, owner.id, [{ subjectType: "user", subjectId: stranger.id, level: "view" }]);
        await app.server.searchService.index(leaf);

        const theirs = await search(stranger.token, `q=Leaf${prefix}`);
        const hit = theirs.hits.find((entry) => entry.containerId === leaf);
        expect(hit?.path.map((entry) => entry.title)).toEqual([`Inward${prefix}`]);

        await acl.replaceGrants(inner, owner.id, []);
    });
});

/**
 * **A date filter is about the thing, not about our copy of it** (ADR 0184).
 *
 * The case the whole change exists for: a chat room opened this afternoon writes nine years of
 * messages whose rows are all stamped today, so "what was said last week" answered with every one of
 * them and "what arrived today" answered with them too. Each fixture here is inserted with the row
 * dates the platform really gives it — now — and with the source's dates beside them, which is the
 * shape a mirror produces.
 */
describe("dates", () => {
    const dated = `dated${nonce}`;
    let sentIn2019: string;
    let sentLastWeek: string;
    let writtenHere: string;
    let editedSince: string;

    const lastWeek = new Date(Date.now() - 7 * 86_400_000);
    const yesterday = new Date(Date.now() - 86_400_000);

    /** A mirrored container: a row written now, standing for something said long ago. */
    async function mirrored(title: string, created: string, updated?: string): Promise<string> {
        const id = uuidv7();
        sortKey += 1;
        await db.insert(containers).values({
            id,
            type: "document",
            pluginId: "dev.note.document",
            parentId: rootId,
            rootId,
            sortKey: `d${sortKey}`,
            title,
            ownerId: owner.id,
            sourceCreatedAt: new Date(created),
            ...(updated ? { sourceUpdatedAt: new Date(updated) } : {})
        });
        return id;
    }

    beforeAll(async () => {
        sentIn2019 = await mirrored(`Ancient ${dated}`, "2019-03-04T11:00:00.000Z");
        sentLastWeek = await mirrored(`Recent ${dated}`, lastWeek.toISOString());
        editedSince = await mirrored(`Corrected ${dated}`, "2019-03-04T11:00:00.000Z", yesterday.toISOString());
        writtenHere = await newContainer("document", `Local ${dated}`);
        for (const id of [sentIn2019, sentLastWeek, editedSince, writtenHere]) {
            await app.server.searchService.index(id);
        }
    });

    it("finds a nine-year-old message by its own date and not by the day it was mirrored", async () => {
        const old = await search(owner.token, `q=${dated}&from=2019-01-01T00:00:00.000Z&to=2019-12-31T23:59:59.999Z`);
        expect(idsOf(old.hits)).toEqual([sentIn2019]);

        // And the other way round: what changed in the last two days is the edit and the container
        // that really was written here — not the four rows this suite wrote a moment ago.
        const since = encodeURIComponent(new Date(Date.now() - 2 * 86_400_000).toISOString());
        const fresh = await search(owner.token, `q=${dated}&from=${since}`);
        expect(idsOf(fresh.hits).sort()).toEqual([editedSince, writtenHere].sort());
    });

    it("filters by when a thing was made, separately from when it last changed", async () => {
        // The corrected one was *written* in 2019 and *changed* yesterday, which is the pair of
        // questions one range could not tell apart.
        const made = await search(
            owner.token,
            `q=${dated}&createdFrom=2019-01-01T00:00:00.000Z&createdTo=2019-12-31T23:59:59.999Z`
        );
        expect(idsOf(made.hits).sort()).toEqual([editedSince, sentIn2019].sort());

        const both = await search(
            owner.token,
            `q=${dated}&createdTo=2019-12-31T23:59:59.999Z&from=${encodeURIComponent(yesterday.toISOString())}`
        );
        expect(idsOf(both.hits)).toEqual([editedSince]);
    });

    it("orders a wordless answer by the source's dates", async () => {
        const { hits } = await search(owner.token, `q=${dated}&createdFrom=2000-01-01T00:00:00.000Z`);
        const order = idsOf(hits);
        // Ranked by what each thing says about itself: last week is above 2019, and the one really
        // written here is above both, however recently the 2019 row was inserted.
        expect(order.indexOf(sentLastWeek)).toBeLessThan(order.indexOf(sentIn2019));
        expect(order.indexOf(writtenHere)).toBeLessThan(order.indexOf(sentIn2019));
    });

    it("hands the hit the dates a reader is shown", async () => {
        const { hits } = await search(owner.token, `q=${dated}`);
        const hit = hits.find((entry) => entry.containerId === editedSince);
        expect(hit?.createdAt).toBe("2019-03-04T11:00:00.000Z");
        expect(hit?.updatedAt).toBe(yesterday.toISOString());

        // Nothing mirrored, so both are this instance's own — written moments ago by this suite.
        const local = hits.find((entry) => entry.containerId === writtenHere);
        expect(Date.parse(local!.createdAt)).toBeGreaterThan(Date.now() - 600_000);
    });
});
