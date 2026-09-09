import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LoroDoc } from "loro-crdt";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Container } from "@note/protocol";
import { createLogger } from "../src/logger.js";
import { loadKey } from "../src/store/crypto.js";
import { LocalDatabase } from "../src/store/database.js";
import { Projection } from "../src/store/projection.js";
import { LocalStore } from "../src/store/store.js";
import { LocalDocuments } from "../src/sync/documents.js";
import { Session } from "../src/session.js";

/**
 * What the projection keeps, and **how completely** (ADR 0061, as widened for the read path).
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
    dir = mkdtempSync(join(tmpdir(), "note-projection-"));
    const session = new Session(join(dir, "session.json"), box, log);
    const sealer = loadKey(box, session.storeKey(), (value) => session.rememberStoreKey(value))!;
    store = new LocalStore(join(dir, "store.sqlite"), sealer, log);
    documents = new LocalDocuments(store, log);
    database = new LocalDatabase(join(dir, "index.pglite"), sealer, log);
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
        // A mail's §5 projection is composed by the plugin that owns the type, server-side, under a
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
