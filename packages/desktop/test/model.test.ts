import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Container } from "@note/protocol";
import { createLogger } from "../src/logger.js";
import { loadKey } from "../src/store/crypto.js";
import { LocalDatabase } from "../src/store/database.js";
import { ContainerModel, filterFieldsIn, type ChildrenSort } from "../src/store/model.js";
import { Projection } from "../src/store/projection.js";
import { LocalStore } from "../src/store/store.js";
import { LocalDocuments } from "../src/sync/documents.js";
import { Session } from "../src/session.js";
import { tempDir } from "./harness/tmp.js";

/**
 * Reading a listing out of rows, the way the server reads one out of its own (ADR 0041).
 *
 * The point of the whole change is that a level held here answers **any** paging of itself, in any
 * order, under any filter — which the response cache could not do, because a page was only ever
 * handed back in the shape it was fetched in. So the assertions below are mostly about paging: page
 * a level by two and the concatenation has to be the level, once, in order, for every sort and both
 * directions. That is the property a cursor either has or does not.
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

let dir: string;
let store: LocalStore;
let database: LocalDatabase;
let projection: Projection;
let model: ContainerModel;

beforeEach(async () => {
    dir = tempDir("note-model-");
    const session = new Session(join(dir, "session.json"), box, log);
    const sealer = loadKey(box, session.storeKey(), (value) => session.rememberStoreKey(value))!;
    store = new LocalStore(join(dir, "store.sqlite"), sealer, log);
    database = new LocalDatabase(dir, sealer, log);
    await database.open();
    projection = new Projection(database, store, new LocalDocuments(store, log), log);
    model = new ContainerModel(database);
});

afterEach(async () => {
    await database?.close();
    store?.close();
});

/** Absorbs a level exactly as the proxy would: one final page, so the parent is marked listed. */
async function level(items: Container[], parentId = parent): Promise<void> {
    projection.absorb(
        "application/json",
        Buffer.from(JSON.stringify({ items: [container({ id: parentId, parentId: null }), ...items] })),
        `/api/containers/${parentId}/children?limit=200`
    );
    projection.absorb(
        "application/json",
        Buffer.from(JSON.stringify({ items, nextCursor: null })),
        `/api/containers/${parentId}/children?limit=200`
    );
    await projection.flush();
}

/** The whole level, walked by `size` at a time, as the shell walks one. */
async function paged(
    size: number,
    options: Partial<Parameters<ContainerModel["children"]>[1]> = {}
): Promise<string[]> {
    const seen: string[] = [];
    let after: string | undefined;
    for (let guard = 0; guard < 50; guard += 1) {
        const page = await model.children(parent, { limit: size, includeDeleted: false, ...options, after });
        expect(page).toBeDefined();
        seen.push(...page!.items.map((item) => item.id));
        if (page!.nextCursor === null) {
            return seen;
        }
        after = page!.nextCursor;
    }
    throw new Error("the listing never ended");
}

describe("the container model", () => {
    it("answers nothing for a level this machine has not seen to its end", async () => {
        // A page that is not the last: the walk was interrupted, or the copy is still running.
        projection.absorb(
            "application/json",
            Buffer.from(JSON.stringify({ items: [container({ id: id(1) })], nextCursor: id(1) })),
            `/api/containers/${parent}/children?limit=200`
        );
        await projection.flush();

        // Not `{items: [...]}`: a listing that is quietly short reads as a folder somebody emptied.
        expect(await model.children(parent, { limit: 200, includeDeleted: false })).toBeUndefined();
    });

    it("pages a level in every order, and the pages are the level", async () => {
        await level([
            container({ id: id(1), title: "Bread", sortKey: "a1", updatedAt: "2026-08-20T00:00:00.000Z" }),
            container({ id: id(2), title: "apricot", sortKey: "a2", updatedAt: "2026-08-19T00:00:00.000Z" }),
            container({ id: id(3), title: "Cider", sortKey: "a0", updatedAt: "2026-08-21T00:00:00.000Z" }),
            container({ id: id(4), title: "damson", sortKey: "a3", updatedAt: "2026-08-18T00:00:00.000Z" }),
            container({ id: id(5), title: "Elder", sortKey: "a4", updatedAt: "2026-08-22T00:00:00.000Z" })
        ]);

        for (const sort of ["tree", "title", "updated", "created"] as ChildrenSort[]) {
            for (const dir of ["asc", "desc"] as const) {
                const whole = await paged(200, { sort, dir });
                expect(whole).toHaveLength(5);
                // The property the cursor either has or does not: paging small must give the same
                // sequence as asking for everything — no gap, no repeat, no reordering.
                expect(await paged(2, { sort, dir })).toEqual(whole);
                expect(await paged(1, { sort, dir })).toEqual(whole);
            }
        }
    });

    it("orders titles the way the platform's own database does", async () => {
        /*
         * The expected order is not a guess. It was **read off the platform's Postgres** — which is
         * `en_US.utf8` under ICU — for exactly these ten titles, chosen to separate the collations
         * PGlite offers: mixed case, a leading underscore, digits, a space inside a word, an accent.
         *
         * PGlite comes up in `C`, where this order is `10 items, 2 items, Bread, Cider, Zebra,
         * _under, a b, ab, apricot, élan` — every lower-case title below every upper-case one. Of the
         * five collations available, `unicode` and `und-x-icu` match the server and `C`,
         * `pg_unicode_fast` and `en_US` do not. Pinned here because `en_US` is the one that would
         * survive a review.
         */
        const titles = ["Bread", "apricot", "Cider", "élan", "Zebra", "_under", "10 items", "2 items", "a b", "ab"];
        await level(titles.map((title, index) => container({ id: id(index + 10), title })));

        const ordered = await model.children(parent, { limit: 200, includeDeleted: false, sort: "title", dir: "asc" });
        expect(ordered?.items.map((item) => item.title)).toEqual([
            "_under",
            "10 items",
            "2 items",
            "a b",
            "ab",
            "apricot",
            "Bread",
            "Cider",
            "élan",
            "Zebra"
        ]);
        // And the same, one page at a time: a keyset compared under a different collation from the
        // one the order applies is a listing that skips and repeats at every page edge.
        expect(await paged(3, { sort: "title", dir: "asc" })).toEqual(ordered?.items.map((item) => item.id));
    });

    it("sorts German the way the platform does, umlauts and eszett included", async () => {
        /*
         * The content this instance holds is mostly English with some German, so the German half is
         * pinned separately — and this order was read off the platform's own database too.
         *
         * It is German **dictionary** order (DIN 5007-1): the umlaut is a tie-break on its base
         * letter rather than a letter of its own, and `ß` ties with `ss`. Asking for a German locale
         * would change none of it, because the rule is in ICU's root collation — `de` and `en` give
         * an identical order for these words. The one convention that differs is the *phonebook*
         * order, which sorts `ä` as `ae` and would put `Müller` before `Muller`; that is for
         * directories of names, and the platform has no such collation.
         *
         * Under the collation PGlite comes up with, every one of these umlaut titles lands in a clump
         * at the end of the folder — `Bär` after `Berlin`, `Öl` and `über` below `_draft`.
         */
        const titles = [
            "Apfel",
            "Äpfel",
            "apfel",
            "Bar",
            "Bär",
            "Berlin",
            "Mueller",
            "Muller",
            "Müller",
            "Ober",
            "Oel",
            "Öl",
            "Strasse",
            "Straße",
            "Uber",
            "über",
            "Zucker",
            "Zürich"
        ];
        await level(titles.map((title, index) => container({ id: id(index + 30), title })));

        const ordered = await model.children(parent, { limit: 200, includeDeleted: false, sort: "title", dir: "asc" });
        expect(ordered?.items.map((item) => item.title)).toEqual([
            "apfel",
            "Apfel",
            "Äpfel",
            "Bar",
            "Bär",
            "Berlin",
            "Mueller",
            "Muller",
            "Müller",
            "Ober",
            "Oel",
            "Öl",
            "Strasse",
            "Straße",
            "Uber",
            "über",
            "Zucker",
            "Zürich"
        ]);
        expect(await paged(4, { sort: "title", dir: "asc" })).toEqual(ordered?.items.map((item) => item.id));
    });

    it("reads a link's title through its target, for both the order and the filter", async () => {
        const target = "01a00000-0000-7000-8000-0000000000ff";
        await level([
            container({ id: id(1), title: "Zebra" }),
            container({ id: id(2), title: "", type: "link", linkTo: target })
        ]);
        // The target lives elsewhere in the tree; a link's own title column is empty by design.
        projection.absorb(
            "application/json",
            Buffer.from(JSON.stringify(container({ id: target, title: "Apple", parentId: null }))),
            `/api/containers/${target}`
        );
        await projection.flush();

        expect(await paged(1, { sort: "title", dir: "asc" })).toEqual([id(2), id(1)]);
        const filtered = await model.children(parent, { limit: 200, includeDeleted: false, query: "app" });
        expect(filtered?.items.map((item) => item.id)).toEqual([id(2)]);
    });

    it("filters by the fields a type names in filterFields, through a link too, as the platform does", async () => {
        const target = "01a00000-0000-7000-8000-0000000000fe";
        await level([
            container({ id: id(1), title: "Quarterly numbers", type: "mail-message", config: { from: "bob@x.test" } }),
            container({
                id: id(2),
                title: "Lunch?",
                type: "mail-thread",
                config: { summary: { latest: { to: ["carol@x.test", "bob@x.test"] } } }
            }),
            container({
                id: id(3),
                title: "Unrelated",
                type: "mail-message",
                config: { from: "erin@x.test", x: "bob" }
            }),
            container({ id: id(4), title: "", type: "link", linkTo: target })
        ]);
        projection.absorb(
            "application/json",
            Buffer.from(
                JSON.stringify(
                    container({
                        id: target,
                        title: "Elsewhere",
                        type: "mail-message",
                        parentId: null,
                        config: { fromName: "Bob" }
                    })
                )
            ),
            `/api/containers/${target}`
        );
        await projection.flush();

        const filtering = new ContainerModel(database, () => ({
            "mail-message": ["from", "fromName"],
            "mail-thread": ["summary.latest.to"]
        }));
        const bob = await filtering.children(parent, { limit: 200, includeDeleted: false, query: "BOB" });
        expect(new Set(bob?.items.map((item) => item.id))).toEqual(new Set([id(1), id(2), id(4)]));

        // Without the listing that names the fields, the filter is the title's alone.
        expect((await model.children(parent, { limit: 200, includeDeleted: false, query: "bob" }))?.items).toEqual([]);
    });

    it("recomputes what it holds when the type listing names new fields", async () => {
        await level([
            container({ id: id(1), title: "Quarterly numbers", type: "mail-message", config: { from: "bob@x.test" } })
        ]);
        let fields: Record<string, string[]> = {};
        const filtering = new ContainerModel(database, () => fields);
        const ask = async () =>
            (await filtering.children(parent, { limit: 200, includeDeleted: false, query: "bob" }))?.items.map(
                (item) => item.id
            );
        expect(await ask()).toEqual([]);
        // The listing arrives — or a plugin update adds a field — after the rows were stored.
        fields = { "mail-message": ["from"] };
        expect(await ask()).toEqual([id(1)]);
        fields = {};
        expect(await ask()).toEqual([]);
    });

    it("reads filterFields out of the held type listing, and nothing out of nothing", () => {
        const held = {
            body: Buffer.from(
                JSON.stringify([
                    { type: "mail-message", filterFields: ["from"] },
                    { type: "document", filterFields: [] },
                    { type: "directory" }
                ])
            )
        };
        expect(filterFieldsIn(held)).toEqual({ "mail-message": ["from"] });
        expect(filterFieldsIn(undefined)).toEqual({});
        expect(filterFieldsIn({ body: Buffer.from("not json") })).toEqual({});
    });

    it("lists only the children of one type when asked, as the platform does", async () => {
        await level([
            container({ id: id(1), title: "hello", type: "rocketchat-message" }),
            container({ id: id(2), title: "Draft message", type: "rocketchat-draft" }),
            container({ id: id(3), title: "again", type: "rocketchat-message" })
        ]);
        const drafts = await model.children(parent, { limit: 200, includeDeleted: false, type: "rocketchat-draft" });
        expect(drafts?.items.map((item) => item.id)).toEqual([id(2)]);
    });

    it("pages a filtered level, matches by field and by title together, in every order", async () => {
        const items: Container[] = [];
        for (let n = 1; n <= 12; n++) {
            const day = String(n + 10).padStart(2, "0");
            items.push(
                container({
                    id: id(n),
                    // Every third by its sender, every fourth by its title, the rest not at all.
                    title: n % 4 === 0 ? `Invoice ${n}` : `Note ${n}`,
                    type: "mail-message",
                    sortKey: `a${String(n).padStart(2, "0")}`,
                    updatedAt: `2026-08-${day}T00:00:00.000Z`,
                    config: { from: n % 3 === 0 ? "billing@x.test" : "friend@x.test" }
                })
            );
        }
        await level(items);
        model = new ContainerModel(database, () => ({ "mail-message": ["from"] }));
        for (const sort of ["tree", "updated"] as ChildrenSort[]) {
            for (const dir of ["asc", "desc"] as const) {
                const byTitle = { sort, dir, query: "inv" };
                const bySender = { sort, dir, query: "billing" };
                expect(new Set(await paged(200, byTitle))).toEqual(new Set([id(4), id(8), id(12)]));
                expect(new Set(await paged(200, bySender))).toEqual(new Set([id(3), id(6), id(9), id(12)]));
                // Paging small gives the same sequence as asking for everything, under a filter too.
                expect(await paged(1, byTitle)).toEqual(await paged(200, byTitle));
                expect(await paged(2, bySender)).toEqual(await paged(200, bySender));
            }
        }
    });

    it("recomputes the filter fields once while several filtered listings wait on it", async () => {
        await level([container({ id: id(1), title: "Hi", type: "mail-message", config: { from: "bob@x.test" } })]);
        const filtering = new ContainerModel(database, () => ({ "mail-message": ["from"] }));
        const original = database.query.bind(database);
        let recomputes = 0;
        database.query = ((sql: string, params?: unknown[]) => {
            if (sql.includes("update container set filter_text = null")) {
                recomputes += 1;
            }
            return original(sql, params);
        }) as typeof database.query;
        // Keystrokes of one search, arriving while the first listing's recompute is still running.
        const answers = await Promise.all(
            ["b", "bo", "bob"].map((query) => filtering.children(parent, { limit: 50, includeDeleted: false, query }))
        );
        database.query = original;
        expect(answers.map((answer) => answer?.items.map((item) => item.id))).toEqual([[id(1)], [id(1)], [id(1)]]);
        expect(recomputes).toBe(1);
    });

    it("takes a wildcard in a query as a character, not as a wildcard", async () => {
        await level([container({ id: id(1), title: "100% cotton" }), container({ id: id(2), title: "10 cotton" })]);
        const found = await model.children(parent, { limit: 200, includeDeleted: false, query: "100%" });
        expect(found?.items.map((item) => item.id)).toEqual([id(1)]);
    });

    it("leaves the trash out, and declines to list it when it is asked for", async () => {
        await level([
            container({ id: id(1), title: "here" }),
            container({ id: id(2), title: "gone", deletedAt: "2026-08-19T00:00:00.000Z" })
        ]);
        expect((await model.children(parent, { limit: 200, includeDeleted: false }))?.items.map((c) => c.id)).toEqual([
            id(1)
        ]);
        // The copy forgets what is deleted, so it cannot say what the trash holds (ADR 0103).
        expect(await model.children(parent, { limit: 200, includeDeleted: true })).toBeUndefined();
    });

    it("hands a batch back in the order it was asked for, minus what it does not hold", async () => {
        await level([container({ id: id(1) }), container({ id: id(2) })]);
        expect((await model.many([id(2), id(9), id(1), id(2)])).map((c) => c.id)).toEqual([id(2), id(1)]);
    });

    it("does not serve a container it has only seen mentioned", async () => {
        projection.absorb(
            "application/json",
            Buffer.from(JSON.stringify({ hits: [{ id: id(7), type: "document", title: "Seen" }] }))
        );
        await projection.flush();

        // Findable — the search index joins this row — and never handed back as a DTO, because its
        // permission and its place among its siblings would both be invented.
        expect(await model.get(id(7))).toBeUndefined();
        expect(await model.many([id(7)])).toEqual([]);
    });

    it("names the tops of the trees, this account's own first", async () => {
        const me = "01a00000-0000-7000-8000-0000000000aa";
        /*
         * What `ContainerService.roots` answers: this account's own root, then whatever is shared
         * with it at top level, by sort key. The shared folder deeper in somebody else's tree is the
         * one that must **not** appear — it keeps the `parent_id` it was given even though the parent
         * itself is unreadable and absent here, which is exactly what makes "no parent" the right
         * question to ask.
         */
        projection.absorb(
            "application/json",
            Buffer.from(
                JSON.stringify({
                    items: [
                        container({
                            id: id(2),
                            parentId: null,
                            ownerId: "01a00000-0000-7000-8000-0000000000bb",
                            sortKey: "b0",
                            title: "Zed"
                        }),
                        // A directory, as `ensureUserRoot` makes every home.
                        container({
                            id: id(1),
                            parentId: null,
                            ownerId: me,
                            type: "directory",
                            sortKey: "z9",
                            title: "Home"
                        }),
                        container({
                            id: id(3),
                            parentId: null,
                            ownerId: "01a00000-0000-7000-8000-0000000000bb",
                            sortKey: "a0",
                            title: "Abe"
                        }),
                        container({
                            id: id(4),
                            parentId: "01a00000-0000-7000-8000-0000000000ff",
                            ownerId: "01a00000-0000-7000-8000-0000000000bb"
                        })
                    ],
                    nextCursor: null
                })
            ),
            `/api/containers/${parent}/children?limit=200`
        );
        await projection.flush();

        const roots = await model.roots(me);

        // Own root first whatever its sort key says, then the shared ones in the server's order.
        expect(roots.map((root) => root.title)).toEqual(["Home", "Abe", "Zed"]);
    });

    it("leaves a deleted root out of the tops", async () => {
        const me = "01a00000-0000-7000-8000-0000000000aa";
        projection.absorb(
            "application/json",
            Buffer.from(
                JSON.stringify({
                    items: [
                        container({ id: id(1), parentId: null, ownerId: me, title: "Home" }),
                        container({
                            id: id(2),
                            parentId: null,
                            ownerId: "01a00000-0000-7000-8000-0000000000bb",
                            title: "Withdrawn",
                            deletedAt: "2026-09-01T00:00:00.000Z"
                        })
                    ],
                    nextCursor: null
                })
            ),
            `/api/containers/${parent}/children?limit=200`
        );
        await projection.flush();

        expect((await model.roots(me)).map((root) => root.title)).toEqual(["Home"]);
    });

    it("round-trips a container through the database unchanged", async () => {
        const original = container({
            id: id(1),
            title: "Wiki",
            type: "wiki",
            icon: "book",
            color: "amber",
            config: { url: "https://w.example", depth: 2 },
            hasChildren: true,
            permission: "admin"
        });
        await level([original]);
        expect(await model.get(id(1))).toEqual(original);
    });
});

describe("where the model agrees with the server, and where it declines (ADR 0103)", () => {
    it("declines a cursor that is not a child of the level, rather than starting again from the top", async () => {
        const elsewhere = "01a00000-0000-7000-8000-00000000dddd";
        await level([container({ id: id(1), sortKey: "a1" }), container({ id: id(2), sortKey: "a2" })]);
        await level([container({ id: id(3), parentId: elsewhere })], elsewhere);

        // The server answers 400; answering page one instead made a pager draw every row twice.
        expect(await model.children(parent, { limit: 1, includeDeleted: false, after: id(3) })).toBeUndefined();
        // A cursor that is a child still pages.
        expect(
            (await model.children(parent, { limit: 1, includeDeleted: false, after: id(1) }))?.items.map((c) => c.id)
        ).toEqual([id(2)]);
    });

    it("declines a listing that asks for the trash, which the copy never keeps", async () => {
        await level([container({ id: id(1) })]);
        expect(await model.children(parent, { limit: 200, includeDeleted: true })).toBeUndefined();
    });

    it("puts the home first — the oldest directory this account owns at the top — then every other root by sort key", async () => {
        const me = "01a00000-0000-7000-8000-0000000000aa";
        const someone = "01a00000-0000-7000-8000-0000000000bb";
        await projection.apply([
            container({
                id: id(1),
                parentId: null,
                ownerId: me,
                type: "directory",
                sortKey: "z9",
                title: "Home",
                createdAt: "2026-01-01T00:00:00.000Z"
            }),
            // Also owned, and newer: `ContainerService.roots` sorts it among the rest by sort key.
            container({
                id: id(2),
                parentId: null,
                ownerId: me,
                type: "directory",
                sortKey: "c0",
                title: "Restored",
                createdAt: "2026-06-01T00:00:00.000Z"
            }),
            container({
                id: id(3),
                parentId: null,
                ownerId: someone,
                type: "directory",
                sortKey: "a0",
                title: "Shared"
            })
        ]);
        expect((await model.roots(me)).map((root) => root.title)).toEqual(["Home", "Shared", "Restored"]);
    });

    it("says a container has children when one arrives under it, and none once the last is gone", async () => {
        // Server-side `hasChildren` is computed live; the column is only what it was when the row came.
        await level([container({ id: id(1), hasChildren: false })]);
        await projection.markListed(id(1));
        await projection.apply([container({ id: id(2), parentId: id(1) })]);
        expect((await model.get(id(1)))?.hasChildren).toBe(true);
        expect((await model.children(parent, { limit: 200, includeDeleted: false }))?.items[0]?.hasChildren).toBe(true);

        await projection.forget(id(2));
        expect((await model.get(id(1)))?.hasChildren).toBe(false);
    });

    it("keeps the server's word on children for a level it has not seen to the end", async () => {
        await level([container({ id: id(1), hasChildren: true })]);
        // Not listed: children may exist that this machine was never sent, so the column still counts.
        expect((await model.get(id(1)))?.hasChildren).toBe(true);
    });
});

describe("a container's files, offline (ADR 0103)", () => {
    const blobId = "01a00000-0000-7000-8000-00000000b10b";
    const blob = (safety: "safe" | "unsafe") => ({
        id: blobId,
        sha256: "a".repeat(64),
        size: 5,
        contentType: "application/pdf",
        status: "ready",
        safety,
        extractionStatus: "ready",
        createdAt: "2026-09-08T10:00:00.000Z"
    });
    const listing = async (containerId: string, blobs: unknown[]) => {
        projection.absorb(
            "application/json",
            Buffer.from(JSON.stringify(blobs)),
            `/api/containers/${containerId}/blobs`
        );
        await projection.flush();
    };

    it("answers nothing for a container whose listing it was never given, even when it holds the row", async () => {
        await level([container({ id: id(1) })]);
        // Under "What you have opened" the row arrives and a pushed listing does not: `[]` here drew
        // every attachment as removed.
        expect(await model.blobs(id(1))).toBeUndefined();

        await listing(id(1), []);
        expect(await model.blobs(id(1))).toEqual([]);
    });

    it("forgets that a listing was taken along with the container", async () => {
        await level([container({ id: id(1) })]);
        await listing(id(1), []);
        await projection.forget(id(1));
        expect(await model.blobs(id(1))).toBeUndefined();
    });

    it("takes a blob's newer flag from its own answer, for every container that lists it", async () => {
        await level([container({ id: id(1) }), container({ id: id(2) })]);
        await listing(id(1), [blob("unsafe")]);
        await listing(id(2), [blob("unsafe")]);

        // What the proxy hands the projection for `GET /api/blobs/:id?containerId=…` and for the `PATCH`.
        projection.absorb("application/json", Buffer.from(JSON.stringify(blob("safe"))), `/api/blobs/${blobId}`);
        await projection.flush();

        expect(await model.blob(blobId, id(1))).toMatchObject({ safety: "safe" });
        expect(await model.blob(blobId, id(2))).toMatchObject({ safety: "safe" });
        expect(await model.blobs(id(2))).toEqual([blob("safe")]);
    });
});
