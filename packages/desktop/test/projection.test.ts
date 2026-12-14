import { join } from "node:path";
import { LoroDoc } from "loro-crdt";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Container } from "@note/protocol";
import { createLogger } from "../src/logger.js";
import { loadKey } from "../src/store/crypto.js";
import { LocalDatabase } from "../src/store/database.js";
import { Projection } from "../src/store/projection.js";
import { LocalStore } from "../src/store/store.js";
import { LocalDocuments } from "../src/sync/documents.js";
import { Session } from "../src/session.js";
import { tempDir } from "./harness/tmp.js";

/**
 * What the projection keeps, and **how completely** (ADR 0041, as widened for the read path).
 *
 * The table used to hold seven columns because it only had to make a container findable. It answers
 * reads now, which turns a question that never mattered into the central one: a listing describes a
 * container in full and a search hit describes the same container in three fields, and a table that
 * takes the last one to arrive would serve rows with invented permissions.
 */

const log = createLogger({ level: "error", console: false });
const box = {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(`enc:${plain}`, "utf8"),
    decryptString: (encrypted: Buffer) => encrypted.toString("utf8").replace(/^enc:/, "")
};

const folder = "01a00000-0000-7000-8000-00000000cccc";
const note = "01a00000-0000-7000-8000-00000000aaaa";

/** A container exactly as the platform composes one. Anything less is a *mention*, not a row. */
function container(overrides: Partial<Container> = {}): Container {
    return {
        id: note,
        type: "document",
        pluginId: "document",
        parentId: folder,
        sortKey: "a0",
        title: "Tuesday meeting",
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

function json(value: unknown): Buffer {
    return Buffer.from(JSON.stringify(value));
}

let dir: string;
let store: LocalStore;
let database: LocalDatabase;
let documents: LocalDocuments;
let projection: Projection;

beforeEach(async () => {
    dir = tempDir("note-projection-");
    const session = new Session(join(dir, "session.json"), box, log);
    const sealer = loadKey(box, session.storeKey(), (value) => session.rememberStoreKey(value))!;
    store = new LocalStore(join(dir, "store.sqlite"), sealer, log);
    documents = new LocalDocuments(store, log);
    database = new LocalDatabase(dir, sealer, log);
    await database.open();
    projection = new Projection(database, store, documents, log);
});

afterEach(async () => {
    await database?.close();
    store?.close();
});

const rowFor = async (id: string): Promise<Record<string, unknown> | undefined> =>
    (await database.query<Record<string, unknown>>("select * from container where id = $1", [id]))[0];

describe("the projection", () => {
    it("keeps every column of a container a listing carried", async () => {
        projection.absorb("application/json", json({ items: [container({ config: { url: "https://w.example" } })] }));
        await projection.flush();

        const row = await rowFor(note);
        expect(row).toMatchObject({
            plugin_id: "document",
            sort_key: "a0",
            permission: "edit",
            has_children: false,
            complete: true
        });
        // Text, not jsonb: the bytes come back as they were given, key order and all. A plugin that
        // compares the config it wrote against the config it reads is a mirror that never settles.
        expect(row?.config).toBe('{"url":"https://w.example"}');
    });

    it("goes on draining after one flush failed", async () => {
        // One failed drain used to leave the chain rejected, so every flush after it failed without
        // writing anything and the copy stopped taking rows until the app restarted.
        vi.spyOn(projection as unknown as { drain(): Promise<void> }, "drain").mockRejectedValueOnce(
            new Error("disk full")
        );
        projection.absorb("application/json", json({ items: [container()] }));
        await expect(projection.flush()).rejects.toThrow("disk full");

        projection.absorb("application/json", json({ items: [container()] }));
        await projection.flush();
        expect(await rowFor(note)).toMatchObject({ complete: true });
    });

    it("takes a container that is only mentioned, and marks it incomplete", async () => {
        // A search hit: the three fields every mention of a container carries, and nothing else.
        projection.absorb("application/json", json({ hits: [{ id: note, type: "document", title: "Tuesday" }] }));
        await projection.flush();

        expect(await rowFor(note)).toMatchObject({ title: "Tuesday", complete: false, permission: null });
    });

    it("does not let a later mention blank a container it already has in full", async () => {
        projection.absorb("application/json", json({ items: [container()] }));
        await projection.flush();
        projection.absorb("application/json", json({ hits: [{ id: note, type: "document", title: "Renamed" }] }));
        await projection.flush();

        const row = await rowFor(note);
        // The mention is discarded whole rather than merged: a row the server described is corrected
        // by the server describing it again, and by nothing else.
        expect(row).toMatchObject({ title: "Tuesday meeting", permission: "edit", complete: true });
    });

    it("does not let a mention in the same burst beat the listing beside it", async () => {
        // One response describing a container it has no row for yet, twice and to two depths — a
        // listing whose items carry embed cards of each other. The **order is the point**: the
        // harvest walks a response in key order, so this puts the shallow description last, where a
        // queue that simply took the newest sighting would keep it. Nothing in the database can
        // catch this one: there is no complete row yet for the `where` clause to protect.
        projection.absorb(
            "application/json",
            json({
                items: [container()],
                hits: [{ id: note, type: "document", title: "Renamed" }]
            })
        );
        await projection.flush();

        expect(await rowFor(note)).toMatchObject({ title: "Tuesday meeting", permission: "edit", complete: true });
    });

    it("promotes a mention when the container itself finally arrives", async () => {
        projection.absorb("application/json", json({ hits: [{ id: note, type: "document", title: "Tuesday" }] }));
        await projection.flush();
        projection.absorb("application/json", json({ items: [container()] }));
        await projection.flush();

        expect(await rowFor(note)).toMatchObject({ permission: "edit", sort_key: "a0", complete: true });
    });

    it("keeps the platform's own text projection, which nothing here could recompute", async () => {
        // A mail's text projection is composed by the plugin that owns the type, server-side, under a
        // budget (ADR 0036). This machine holds no such thing and cannot make one.
        projection.absorb(
            "application/json",
            json({ text: "Subject: lunch\n\nAt one.", source: "plugin", truncated: true }),
            `/api/containers/${note}/text`
        );
        await projection.flush();

        const rows = await database.query<Record<string, unknown>>("select * from container_text");
        expect(rows).toEqual([
            { container_id: note, text: "Subject: lunch\n\nAt one.", source: "plugin", truncated: true }
        ]);
    });

    it("keeps which blobs a container references, in order", async () => {
        const blob = (id: string) => ({
            id,
            sha256: "a".repeat(64),
            size: 12,
            contentType: "image/png",
            status: "ready",
            safety: "safe",
            extractionStatus: "unsupported",
            createdAt: "2026-08-18T10:00:00.000Z"
        });
        const first = "01a00000-0000-7000-8000-0000000b0001";
        const second = "01a00000-0000-7000-8000-0000000b0002";
        projection.absorb("application/json", json([blob(first), blob(second)]), `/api/containers/${note}/blobs`);
        await projection.flush();

        expect(
            await database.query<{ blob_id: string }>(
                "select blob_id from container_blob where container_id = $1 order by position",
                [note]
            )
        ).toEqual([{ blob_id: first }, { blob_id: second }]);

        // Detached upstream. The listing *is* the set, so a shorter one has to shorten the copy —
        // otherwise a card stays on screen offline for an attachment that is gone.
        projection.absorb("application/json", json([blob(second)]), `/api/containers/${note}/blobs`);
        await projection.flush();
        expect(
            await database.query<{ blob_id: string }>("select blob_id from container_blob where container_id = $1", [
                note
            ])
        ).toEqual([{ blob_id: second }]);
    });

    /**
     * **A listing that names one blob twice, which the platform has served** (2026-09-10).
     *
     * `blob_reference` is unique per *role*, so a container holding the same bytes as `content` and as
     * `outbound` — a mirrored chat channel, a file with an export — was two entries in an answer with
     * no role in it. `container_blob` is keyed `(container_id, blob_id)` and a drain writes a batch of
     * it in one `insert … on conflict`, which Postgres refuses outright when the key repeats.
     *
     * The assertion is about the *other* container, not the offender. The drain deletes every listed
     * container's rows before inserting any, so the throw left the whole batch empty and skipped the
     * search bodies after it: a copy that reported itself complete with no files in it. Reported as
     * a PDF that would not open on a machine that had just finished copying it.
     */
    it("keeps a blob once when the listing names it twice, and the rest of the batch with it", async () => {
        const other = "01a00000-0000-7000-8000-00000000bbbb";
        const blob = (id: string) => ({
            id,
            sha256: "a".repeat(64),
            size: 12,
            contentType: "application/pdf",
            status: "ready",
            safety: "safe",
            extractionStatus: "unsupported",
            createdAt: "2026-08-18T10:00:00.000Z"
        });
        const twice = "01a00000-0000-7000-8000-0000000b0003";
        const once = "01a00000-0000-7000-8000-0000000b0004";
        projection.absorb("application/json", json([blob(twice), blob(twice)]), `/api/containers/${note}/blobs`);
        projection.absorb("application/json", json([blob(once)]), `/api/containers/${other}/blobs`);
        await projection.flush();

        expect(
            await database.query<{ container_id: string; blob_id: string }>(
                "select container_id, blob_id from container_blob order by container_id, position"
            )
        ).toEqual([
            { container_id: note, blob_id: twice },
            { container_id: other, blob_id: once }
        ]);
    });

    /**
     * **A row the database will not take costs itself, and not the drain** (2026-09-10).
     *
     * The deletes for every listed container run before any insert, so a statement that throws leaves
     * the whole batch's attachments removed and not put back — and the search bodies after it unwritten.
     * That is what turned one duplicated blob id into a copy with no files in it at all. The offender
     * here is a blob id the column will not hold; what is asserted is that everything around it landed.
     */
    it("keeps the rest of a batch when one blob row will not go in", async () => {
        const other = "01a00000-0000-7000-8000-00000000cccc";
        const blob = (id: string) => ({
            id,
            sha256: "a".repeat(64),
            size: 12,
            contentType: "application/pdf",
            status: "ready",
            safety: "safe",
            extractionStatus: "unsupported",
            createdAt: "2026-08-18T10:00:00.000Z"
        });
        const poison = "01a00000-0000-7000-8000-0000000b0005";
        const good = "01a00000-0000-7000-8000-0000000b0006";

        /*
         * The refusal is staged rather than provoked, because what a *listing* can carry is already
         * narrowed by `blobSchema` — anything the database would reject on its face never reaches it.
         * The case this guards is the other one: a statement the database will not take for a reason
         * belonging to the statement, which is what a repeated conflict key was. So one write fails,
         * and only while it carries the offending row alongside another.
         */
        const failing = Object.create(database) as LocalDatabase;
        failing.write = async (text: string, params: unknown[] = []) => {
            if (text.includes("container_blob") && params.includes(poison) && params.includes(good)) {
                throw new Error("cannot affect row a second time");
            }
            await database.write(text, params);
        };
        const guarded = new Projection(failing, store, documents, log);
        guarded.absorb("application/json", json([blob(poison)]), `/api/containers/${note}/blobs`);
        guarded.absorb("application/json", json([blob(good)]), `/api/containers/${other}/blobs`);
        await guarded.flush();

        // Both, one at a time: the batch was the optimisation, and neither row was the problem.
        expect(
            await database.query<{ container_id: string; blob_id: string }>(
                "select container_id, blob_id from container_blob order by container_id"
            )
        ).toEqual([
            { container_id: note, blob_id: poison },
            { container_id: other, blob_id: good }
        ]);
    });

    /**
     * **A whole first copy's worth of levels, in batches** (2026-09-09).
     *
     * `Backfill.copyEverything` calls this once with every id in the copy, and it used to be a round
     * trip to PGlite each — a minute of database time at a hundred thousand containers, spent after
     * the copy has otherwise finished. Written as a statement per two hundred, which also means the
     * ids go through the `uuid[]` cast rather than one at a time: this is the test that they do.
     */
    it("marks a whole copy's levels known in one go", async () => {
        const ids = Array.from(
            { length: 250 },
            (_, index) => `01a00000-0000-7000-8000-${String(index).padStart(12, "0")}`
        );
        // One of them already exists as a real row, so the conflict clause is exercised as well as
        // the insert: a level is usually marked on a container the copy already holds.
        projection.absorb("application/json", json({ items: [container({ id: ids[0] })] }));
        await projection.flush();

        await projection.markManyListed(ids);

        const [counted] = await database.query<{ listed: number }>(
            "select count(*)::int as listed from container where listed"
        );
        expect(counted?.listed).toBe(ids.length);
        // And the row that was already there kept everything it had.
        expect((await rowFor(ids[0]!))?.title).toBe("Tuesday meeting");
    });

    /**
     * **The push says `complete` once, on its last frame** (2026-09-12).
     *
     * So the copy's claim — every container this account can read is here, therefore every level in
     * it is whole — has to be made about the copy rather than about the rows that happened to be in
     * that frame. It was made about the frame, which left every level delivered earlier refusing a
     * listing offline: `e2e-offline`'s paging spec caught it as a 503 from a folder the copy held in
     * full.
     */
    it("marks every level the copy holds, not only the frame that said so", async () => {
        const early = "01a00000-0000-7000-8000-00000000eee1";
        const late = "01a00000-0000-7000-8000-00000000eee2";
        projection.absorb("application/json", json({ items: [container({ id: early })] }));
        await projection.flush();
        projection.absorb("application/json", json({ items: [container({ id: late })] }));
        await projection.flush();

        await projection.markEveryLevelListed();

        const listed = await database.query<{ id: string }>("select id from container where listed order by id");
        expect(listed.map((row) => row.id)).toEqual(expect.arrayContaining([early, late]));
    });

    /**
     * **A row the copy already holds, heard about again, is not written again** (2026-09-16).
     *
     * The copy hears the same rows constantly — each reconnection's push from its watermark, each walk
     * page's sibling listings, each launch's catch-up — and an unconditional upsert wrote a new version
     * of every one: 19 MB for 20,000 unchanged rows through the push and 89 MB through the walk, each
     * page sealed on the way to disk. `xmin` is the transaction that wrote the version a read sees, so
     * it standing still is the proof nothing was written; and a real change must still move it.
     */
    it("leaves a row it already holds alone, and still takes a change", async () => {
        const version = async (table: string, key: string): Promise<string | undefined> =>
            (await database.query<{ xmin: string }>(`select xmin::text from ${table} where ${key} = $1`, [note]))[0]
                ?.xmin;
        await projection.apply([container()]);
        projection.absorb("application/json", json({ items: [container()] }));
        await projection.flush();
        await projection.markManyListed([note]);
        const before = {
            row: await version("container", "id"),
            search: await version("search_document", "container_id")
        };

        await projection.apply([container()]);
        projection.absorb("application/json", json({ items: [container()] }));
        await projection.flush();
        await projection.markManyListed([note]);
        expect(await version("container", "id")).toBe(before.row);
        expect(await version("search_document", "container_id")).toBe(before.search);

        await projection.apply([container({ title: "Wednesday meeting" })]);
        expect(await version("container", "id")).not.toBe(before.row);
        expect((await rowFor(note))?.title).toBe("Wednesday meeting");
        // And a level stays listed through a row being rewritten.
        expect((await rowFor(note))?.listed).toBe(true);
    });

    /**
     * **Never an older row over a newer one** (2026-12-14). A catch-up page read before a rename can
     * arrive after the rename's live frame, and a listing can race the push; the copy put the older
     * row back and answered the windows with it until the row next changed.
     */
    it("refuses a row older than the one it holds, and takes an equal or unnumbered one", async () => {
        await projection.apply([container({ title: "Renamed", rev: 7 })]);
        await projection.apply([container({ title: "Before the rename", rev: 6 })]);
        expect((await rowFor(note))?.title).toBe("Renamed");
        // Through a listing too, which is the walk's way in.
        projection.absorb("application/json", json({ items: [container({ title: "Before the rename", rev: 6 })] }));
        await projection.flush();
        expect((await rowFor(note))?.title).toBe("Renamed");

        // A grant does not move `rev`, so the same `rev` with a new level is the newer answer.
        await projection.apply([container({ title: "Renamed", permission: "view", rev: 7 })]);
        expect((await rowFor(note))?.permission).toBe("view");
        // An older server's row, or one this machine asserts, is taken — and the held `rev` stays.
        await projection.apply([container({ title: "Made here", rev: 3 })], { asserted: true });
        expect(await rowFor(note)).toMatchObject({ title: "Made here", rev: 7 });
        await projection.apply([container({ title: "Before the rename", rev: 6 })]);
        expect((await rowFor(note))?.title).toBe("Made here");
    });

    /**
     * **And offline search says what the row says** (2026-12-14). The container upsert refused the
     * older row, while the search row beside it took its title anyway — so the copy listed the new
     * name and found the container only under the old one.
     */
    it("keeps an older row's title out of offline search too", async () => {
        const searchTitle = async (): Promise<string | undefined> =>
            (
                await database.query<{ title: string }>("select title from search_document where container_id = $1", [
                    note
                ])
            )[0]?.title;
        // The index is written by the harvest of what the copy keeps (a listing), not by the push.
        const listed = async (row: Container): Promise<void> => {
            projection.absorb("application/json", json({ items: [row] }));
            await projection.flush();
        };
        await listed(container({ title: "Renamed", rev: 7 }));
        expect(await searchTitle()).toBe("Renamed");
        await listed(container({ title: "Before the rename", rev: 6 }));
        expect((await rowFor(note))?.title).toBe("Renamed");
        expect(await searchTitle()).toBe("Renamed");
        // A search hit from an index that has not caught up with the rename is a mention, and the
        // container table already ignores those for a row it holds in full.
        projection.absorb("application/json", json({ hits: [{ id: note, type: "document", title: "Stale hit" }] }));
        await projection.flush();
        expect(await searchTitle()).toBe("Renamed");
        // A row this machine asserts moves it, and an older one heard afterwards does not move it back.
        await projection.apply([container({ title: "Made here" })], { asserted: true });
        await listed(container({ title: "Before the rename", rev: 6 }));
        expect(await searchTitle()).toBe("Made here");
        // And a newer one still does.
        await listed(container({ title: "Wednesday meeting", rev: 8 }));
        expect(await searchTitle()).toBe("Wednesday meeting");
    });

    /**
     * **A pushed rename is found under its new name at once** (2026-12-14). The push writes the
     * container, and the search row beside it waited for the next harvest that mentioned it.
     */
    it("brings an existing search row level with a pushed row", async () => {
        const searchTitle = async (): Promise<string | undefined> =>
            (
                await database.query<{ title: string }>("select title from search_document where container_id = $1", [
                    note
                ])
            )[0]?.title;
        projection.absorb("application/json", json({ items: [container({ title: "Renamed", rev: 7 })] }));
        await projection.flush();
        expect(await searchTitle()).toBe("Renamed");

        await projection.apply([container({ title: "Pushed name", rev: 8 })]);
        expect(await searchTitle()).toBe("Pushed name");
        // And an older push is refused by the container, so the search row does not move either.
        await projection.apply([container({ title: "Older push", rev: 5 })]);
        expect(await searchTitle()).toBe("Pushed name");
    });

    /**
     * **A long write lets the rest of the process in between its statements** (2026-09-16).
     *
     * PGlite resolves a query without ever giving the event loop a turn, so a copy's worth of
     * statements was one unbroken stall — 579 ms for 20,000 pushed rows, 1.6 s for the walk's — during
     * which the window's requests, the socket's frames and every timer waited. A `setImmediate` queued
     * before the write runs only once the loop turns, so it having run by the end is the proof.
     */
    it("gives the event loop a turn while it writes", async () => {
        let turned = false;
        setImmediate(() => {
            turned = true;
        });
        await projection.apply([container()]);
        expect(turned).toBe(true);
    });

    /**
     * **The rebuild's read of the cache yields too** (ADR 0041). Before a single statement, it unseals,
     * decompresses and parses every stored answer — synchronously, measured as one 1.09 s stall at
     * 24,000 containers — and on Windows 1.0.12 ran it on every launch. A turn taken mid-sweep shows
     * up as the loop having moved between the first read and the last.
     */
    it("gives the event loop a turn while it reads the cache for a rebuild", async () => {
        for (let index = 0; index < 20; index += 1) {
            const id = `01a00000-0000-7000-8000-${String(index).padStart(12, "0")}`;
            store.put(`/api/containers/${id}`, {
                status: 200,
                contentType: "application/json",
                body: json(container({ id }))
            });
        }
        let turns = 0;
        const counting = setInterval(() => (turns += 1), 0);
        const seen: number[] = [];
        const read = store.get.bind(store);
        store.get = (path, options) => {
            seen.push(turns);
            // A slow disk, deterministically: each read takes longer than a slice.
            const until = Date.now() + 25;
            while (Date.now() < until) {
                // spin
            }
            return read(path, options);
        };
        try {
            await projection.rebuild();
        } finally {
            clearInterval(counting);
        }
        // The sweep is the first twenty reads; anything after is the drain, which yields on its own.
        expect(seen.length).toBeGreaterThanOrEqual(20);
        expect(seen[19]).toBeGreaterThan(seen[0]!);
    });

    /**
     * Reading the cache to rebuild the index is not somebody **using** a page. Marking every row used
     * made the whole copy equally recent, so the next eviction dropped by insertion order — the page
     * just read along with the one untouched for a month — and it was a write per row besides.
     */
    it("does not mark the cache used when it reads it for a rebuild", async () => {
        // Read last, so the one to keep — and first in the table's own order, so a rebuild that marks
        // what it reads marks the other one after it.
        const recent = `/api/containers/${note}`;
        const stale = `/api/containers/${folder}`;
        store.put(recent, { status: 200, contentType: "application/json", body: json(container()) });
        store.put(stale, { status: 200, contentType: "application/json", body: json(container({ id: folder })) });
        store.get(recent);
        await new Promise((resolve) => setImmediate(resolve));
        await projection.rebuild();
        await new Promise((resolve) => setImmediate(resolve));

        store.enforce({ mode: "recent", limitBytes: Math.max(store.size().bytes - 1, 1) });
        expect(store.has(recent)).toBe(true);
        expect(store.has(stale)).toBe(false);
    });

    /**
     * **A burst of forgets is a few statements, not five per container** (ADR 0179). The change feed
     * reports a re-imported chat room as thousands of removals at once, and five queued deletes per
     * container froze the main process for seconds. Gathered, they must still all go — and a row
     * written again inside the same burst must survive it, as it did when each forget was its own
     * statement queued ahead of the write.
     */
    it("forgets a burst together, and keeps a row written again inside it", async () => {
        const ids = Array.from(
            { length: 450 },
            (_, index) => `01a00000-0000-7000-8000-${String(index).padStart(12, "0")}`
        );
        await projection.apply(ids.map((id) => container({ id })));

        const write = database.write.bind(database);
        let statements = 0;
        database.write = (text, params) => {
            statements += 1;
            return write(text, params);
        };
        const forgetting = ids.map((id) => projection.forget(id));
        const back = container({ id: ids[7]!, title: "restored" });
        const applied = projection.apply([back]);
        await Promise.all([...forgetting, applied]);

        const left = await database.query<{ id: string; title: string }>("select id, title from container");
        expect(left).toEqual([{ id: ids[7], title: "restored" }]);
        // Three batches of five deletes, plus the one upsert — not 2,250 statements.
        expect(statements).toBeLessThanOrEqual(16);
    });

    /**
     * **The database checkpoints itself after writing** (2026-09-16). PGlite has no checkpointer, so
     * nothing else ever does until a clean close — and a launch after anything else replayed the
     * whole session's log: 2.1 s of stall at 20,000 containers, against 0.19 s.
     */
    it("checkpoints a while after a write, so a crash leaves little to replay", async () => {
        const session = new Session(join(dir, "session.json"), box, log);
        const sealer = loadKey(box, session.storeKey(), (value) => session.rememberStoreKey(value))!;
        const quick = new LocalDatabase(join(dir, "quick"), sealer, log, { checkpointAfterMs: 50 });
        await quick.open();
        try {
            const lsn = async (): Promise<string | undefined> =>
                (
                    await quick.query<{ lsn: string }>(
                        "select checkpoint_lsn::text as lsn from pg_control_checkpoint()"
                    )
                )[0]?.lsn;
            const before = await lsn();
            await quick.write("insert into meta (key, value) values ('probe', 'x')");
            await new Promise((resolve) => setTimeout(resolve, 400));
            expect(await lsn()).not.toBe(before);
        } finally {
            await quick.close();
        }
    });

    it("still makes a mentioned container findable", async () => {
        const peer = new LoroDoc();
        peer.getText("content").insert(0, "the hardware migration");
        peer.commit();
        documents.apply(note, "content", peer.export({ mode: "snapshot" }));

        projection.absorb("application/json", json({ hits: [{ id: note, type: "document", title: "Tuesday" }] }));
        projection.touched(note);
        await projection.flush();

        // `search_document` joins `container`, so an incomplete row is what keeps a container the copy
        // has only ever seen mentioned inside the index at all.
        const found = await database.query<{ container_id: string }>(
            "select sd.container_id from search_document sd join container c on c.id = sd.container_id" +
                " where sd.body <> ''"
        );
        expect(found.map((row) => row.container_id)).toEqual([note]);
    });
});
