import { eq, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import type { FirstCopy } from "@note/protocol";
import { ChangeFeed } from "../src/containers/changes.js";
import type { ContainerService } from "../src/containers/service.js";
import { loadConfig, type Config } from "../src/config.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { containers, identities, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";

/**
 * The instance's clock and the feed over it (ADR 0103).
 *
 * Against a real Postgres because the clock **is** a database object: a sequence two tables draw from
 * and a trigger that cannot be forgotten by application code. A mock would be testing the mock.
 */
const prefix = `changetest-${Date.now()}`;
const password = "test-password-not-secret";

let config: Config;
let app: App;
let db: Database;
let close: () => Promise<void>;
let service: ContainerService;
let feed: ChangeFeed;

const owner = { id: uuidv7(), email: `${prefix}-owner@example.test` };
const stranger = { id: uuidv7(), email: `${prefix}-stranger@example.test` };

async function folder(parentId: string, title: string) {
    return service.create(owner.id, { type: "directory", parentId, title, icon: null, config: null });
}

/**
 * The suite's feed, which waits before each answer until every number drawn before it was asked has
 * landed.
 *
 * The feed stops below any transaction that has drawn a number and is still open, and this database
 * is shared — with the dev stack and with every other suite running beside this one — so a row a test
 * has just written can be held back for as long as somebody else's writer is open. That is the feed
 * being right; a test that wants its own row back waits for it, as a reader would.
 */
function landing(live: ChangeFeed): ChangeFeed {
    const landed = async () => {
        const target = await live.latest();
        const deadline = Date.now() + 30_000;
        while ((await live.now()) < target && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
    };
    const wrapped = Object.create(live) as ChangeFeed;
    wrapped.since = async (...args) => (await landed(), live.since(...args));
    wrapped.now = async () => (await landed(), live.now());
    return wrapped;
}

async function revOf(id: string): Promise<number> {
    const [row] = await db.select({ rev: containers.rev }).from(containers).where(eq(containers.id, id)).limit(1);
    return Number(row?.rev ?? 0);
}

beforeAll(async () => {
    config = loadConfig({
        ...process.env,
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        AUTH_SECRET: "test-secret-that-is-long-enough-for-the-checks",
        // No settle window: these create a row and read the feed in the same tick, and the window is
        // there for transactions that straddle each other rather than for anything a test does.
        CHANGE_SETTLE_SECONDS: "0",
        DATABASE_URL: process.env.DATABASE_URL ?? "postgres://note:note@127.0.0.1:5432/note"
    } as NodeJS.ProcessEnv);

    const owned = createDatabase(config);
    db = owned.db;
    close = owned.close;
    app = await buildApp(config, { db });
    service = app.server.containerService;
    feed = landing(app.server.changes);

    for (const user of [owner, stranger]) {
        await db.insert(users).values({
            id: user.id,
            email: user.email,
            displayName: user.email,
            role: "member",
            passwordHash: await hashPassword(password)
        });
        await db.insert(identities).values({ id: uuidv7(), userId: user.id, provider: "local", subject: user.id });
    }
});

afterAll(async () => {
    if (db) {
        const ids = sql`(select id from "user" where email like ${`${prefix}%`})`;
        // Tombstones outlive the rows by design, so this suite's have to be named before they are.
        const removalIds = sql`(select id from container where owner_id in ${ids})`;
        await db.execute(sql`delete from container where owner_id in ${ids}`);
        await db.execute(sql`delete from container_removal where container_id in ${removalIds}`);
        await db.execute(sql`delete from session where user_id in ${ids}`);
        await db.execute(sql`delete from identity where user_id in ${ids}`);
        await db.execute(sql`delete from "user" where email like ${`${prefix}%`}`);
    }
    await app?.close();
    await close?.();
});

describe("the clock", () => {
    /**
     * The trigger, which is the whole reason `rev` can be trusted. There are more than thirty places
     * that write a container row and not one of them mentions this column.
     */
    it("moves on every write, without anything asking it to", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const made = await folder(root.id, "clocked");
        const atCreate = await revOf(made.id);
        expect(atCreate).toBeGreaterThan(0);

        await service.update(owner.id, made.id, { title: "renamed" });
        const atRename = await revOf(made.id);
        expect(atRename).toBeGreaterThan(atCreate);

        // Including a write nothing in the application layer knows is a "change".
        await db.execute(sql`update container set updated_at = updated_at where id = ${made.id}`);
        expect(await revOf(made.id)).toBeGreaterThan(atRename);
    });

    /** One sequence, so a single watermark orders rows and documents together. */
    it("hands container rows and CRDT updates numbers from the same counter", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const before = await feed.now();
        const made = await folder(root.id, "same counter");
        const rev = await revOf(made.id);
        expect(rev).toBeGreaterThan(before);

        const [seq] = await db.execute<{ value: string }>(sql`select nextval('note_change_seq') as value`);
        expect(Number(seq!.value)).toBeGreaterThan(rev);
    });

    /**
     * `now()` is the tables' maxima and not the sequence's `last_value`, which counts numbers handed
     * out to transactions that may not have committed — a reader storing that would step over changes
     * it could not have seen.
     */
    it("reports a clock that never runs ahead of what is committed", async () => {
        // In this order: the sequence only moves on, so read after the clock it bounds it.
        const now = await feed.now();
        const [handedOut] = await db.execute<{ value: string }>(sql`select last_value as value from note_change_seq`);
        expect(now).toBeLessThanOrEqual(Number(handedOut!.value));
    });

    it("is not held back by a side that has simply been quiet", async () => {
        /*
         * The watermark is the lowest **ceiling** of the three sides, and a side puts a ceiling on it
         * only where it is unsettled. That used to be conflated with a side's *maximum*, which is a
         * different number entirely on a side nobody has touched: measured on the development
         * instance, `crdt_update` peaked 190,000 revisions below `container`, because nobody had
         * edited a document in a while — and every reader was told it stood that far back.
         *
         * Harmless while the only consumer polled a feed and simply re-read a range it already had.
         * Not harmless once the server pushes (ADR 0103): a client reconnecting with such a watermark
         * was sent its entire workspace again, every time. Caught exactly that way.
         */
        const root = await service.ensureUserRoot(owner.id);
        const made = await folder(root.id, "after the quiet side");

        // The clock has to cover a row that is committed, whatever the other two sides last did.
        expect(await feed.now()).toBeGreaterThanOrEqual(await revOf(made.id));
    });

    /**
     * A number handed out and not yet visible is a transaction still in flight. The ceiling used to be
     * "the oldest young row, less one", which named that number — and a reader resuming there with
     * `> watermark` skipped it for good once it committed (2026-12-14).
     */
    it("never names a revision that is handed out and not yet committed", async () => {
        const short = new ChangeFeed(db, app.server.aclService, 2);
        const root = await service.ensureUserRoot(owner.id);
        const before = await folder(root.id, "settled before the gap");
        await new Promise((resolve) => setTimeout(resolve, 2_300));
        const [held] = await db.execute<{ value: string }>(sql`select nextval('note_change_seq') as value`);
        await folder(root.id, "young above the gap");

        expect(await short.now()).toBeLessThan(Number(held!.value));
        expect(await revOf(before.id)).toBeLessThan(Number(held!.value));
    });

    /**
     * **A writer still open is never stepped over, however long it has been open** (2026-12-14).
     *
     * The ceiling used to be age alone: a row older than the settle window counted as settled. So a
     * transaction that drew a number and stayed open past the window was passed by a reader that
     * resumed above a later number that had committed, and the row it then committed was below that
     * reader's watermark for good. Proved here with a one-second window held open past, and with no
     * window at all: the transaction's start is what bounds the answer now, not anybody's age.
     */
    it("never passes a revision whose transaction is still open, past the window", async () => {
        const short = new ChangeFeed(db, app.server.aclService, 1);
        const root = await service.ensureUserRoot(owner.id);
        const held = await folder(root.id, "written by a long transaction");
        const before = await short.now();

        let release!: () => void;
        const released = new Promise<void>((resolve) => (release = resolve));
        let drawn!: (rev: number) => void;
        const drew = new Promise<number>((resolve) => (drawn = resolve));
        const writer = db.transaction(async (tx) => {
            const [row] = await tx
                .update(containers)
                .set({ title: "drawn, not yet committed" })
                .where(eq(containers.id, held.id))
                .returning({ rev: containers.rev });
            drawn(Number(row!.rev));
            await released;
        });

        try {
            const inFlight = await drew;
            const above = await folder(root.id, "committed above it");
            expect(await revOf(above.id)).toBeGreaterThan(inFlight);
            // Both numbers are now older than the window; only the open transaction holds the answer.
            await new Promise((resolve) => setTimeout(resolve, 1_300));

            const during = await short.since(owner.id, before, 500);
            expect(during.watermark).toBeLessThan(inFlight);
            expect(during.now).toBeLessThan(inFlight);
            expect(during.rows.map((row) => row.container.id)).not.toContain(above.id);
            // The suite's own feed, unwrapped — the wrapper would wait for this very transaction.
            expect(await app.server.changes.now()).toBeLessThan(inFlight);

            release();
            await writer;
            const after = await landing(short).since(owner.id, during.watermark, 500);
            const ids = after.rows.map((row) => row.container.id);
            expect(ids).toContain(held.id);
            expect(ids).toContain(above.id);
            expect(after.watermark).toBeGreaterThanOrEqual(await revOf(above.id));
        } finally {
            release();
            await writer;
        }
    });
});

describe("the feed", () => {
    it("reports what changed since a watermark and nothing else", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const before = await feed.now();
        const made = await folder(root.id, "after the watermark");

        const changes = await feed.since(owner.id, before, 500);
        const ids = changes.rows.map((row) => row.container.id);
        expect(ids).toContain(made.id);
        expect(changes.complete).toBe(true);
        expect(changes.watermark).toBeGreaterThanOrEqual(await revOf(made.id));

        // And asking again from the new watermark reports nothing at all, which is the point of it.
        const second = await feed.since(owner.id, changes.watermark, 500);
        expect(second.rows.map((row) => row.container.id)).not.toContain(made.id);
    });

    it("reports a container going to the trash, so a copy can drop it", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const doomed = await folder(root.id, "about to go");
        const before = await feed.now();
        await service.remove(owner.id, doomed.id);

        const changes = await feed.since(owner.id, before, 500);
        const entry = changes.rows.find((row) => row.container.id === doomed.id);
        expect(entry).toBeDefined();
        expect(entry!.container.deletedAt).not.toBeNull();
    });

    /**
     * **What used to be the limit of the whole mechanism** (ADR 0103).
     *
     * A row deleted outright is not there to carry a `rev`, so no query over the table can mention
     * it — and for one release the reader compensated by walking the whole instance once a day, which
     * is O(n) for ever on a platform where most containers are written once and kept. The removals
     * log is the missing half: the transaction that destroys a row writes a tombstone on the same
     * clock, so `removed` carries what `rows` cannot.
     */
    it("reports a container that was deleted outright", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const gone = await folder(root.id, "purged");
        await service.remove(owner.id, gone.id);
        const before = await feed.now();
        await service.purgeSubtree(gone.id);

        const changes = await feed.since(owner.id, before, 500);
        // Not in `rows` — there is no row — and that is exactly why there is a second list.
        expect(changes.rows.map((row) => row.container.id)).not.toContain(gone.id);
        expect(changes.removed).toContain(gone.id);
    });

    /** Every id the purge took, not only the one that was asked for. */
    it("reports a whole destroyed subtree, not just its top", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const top = await folder(root.id, "region");
        const middle = await folder(top.id, "middle");
        const leaf = await folder(middle.id, "leaf");
        await service.remove(owner.id, top.id);
        const before = await feed.now();
        await service.purgeSubtree(top.id);

        const changes = await feed.since(owner.id, before, 500);
        expect(changes.removed.sort()).toEqual([top.id, middle.id, leaf.id].sort());
    });

    /**
     * A tombstone is written **inside** the transaction that deletes, so there is no instant in which
     * the row is gone and the record of it going is not. A reader landing in that instant would
     * advance its watermark past a removal nothing would ever mention again — and with no full pass
     * left, "never again" is literal.
     */
    it("writes the tombstone and destroys the row in one transaction", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const gone = await folder(root.id, "atomic");
        await service.remove(owner.id, gone.id);
        await service.purgeSubtree(gone.id);

        const rows = await db.execute<{ same: boolean }>(sql`
            select (select count(*) from container where id = ${gone.id}) = 0
               and (select count(*) from container_removal where container_id = ${gone.id}) = 1 as same
        `);
        expect(rows[0]?.same).toBe(true);
    });

    /**
     * The tombstone's number comes from the same counter as everything else, which is what lets a
     * reader keep one watermark for three tables.
     */
    it("numbers a removal on the same clock as a change", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const gone = await folder(root.id, "numbered");
        const madeAt = await revOf(gone.id);
        await service.remove(owner.id, gone.id);
        await service.purgeSubtree(gone.id);

        const rows = await db.execute<{ rev: string }>(sql`
            select rev from container_removal where container_id = ${gone.id}
        `);
        expect(Number(rows[0]?.rev)).toBeGreaterThan(madeAt);
    });

    /**
     * **The settle window** (ADR 0103), which is what makes losing the full pass safe.
     *
     * A transaction can take a lower number than one that commits before it, so a watermark that ran
     * to the newest committed row could step over a change — or a removal — that had not landed yet.
     * With a window, the answer stops short of anything too young to be sure of. This suite runs with
     * it switched off, so it is proved here with a feed that has one.
     */
    it("holds the watermark short of changes too young to be sure of", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const before = await feed.now();
        const fresh = await folder(root.id, "just now");

        const patient = new ChangeFeed(db, app.server.aclService, 3600);
        const answer = await patient.since(owner.id, before, 500);

        expect(answer.rows.map((row) => row.container.id)).not.toContain(fresh.id);
        expect(answer.watermark).toBeLessThan(await revOf(fresh.id));
        // And it is not "incomplete": nothing was cut short by the limit, and a reader that looped on
        // this would spin until the window passed.
        expect(answer.complete).toBe(true);
    });

    it("reports a document that changed, by container and kind", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const page = await service.create(owner.id, {
            type: "document",
            parentId: root.id,
            title: "with a document",
            icon: null,
            config: null
        });
        const before = await feed.now();
        await app.server.contentWriter.write(
            owner.id,
            page.id,
            "document",
            "Some words the feed should notice.",
            "replace"
        );

        const changes = await feed.since(owner.id, before, 500);
        expect(changes.documents.some((doc) => doc.containerId === page.id && doc.kind === "content")).toBe(true);
    });

    /**
     * Compaction folds a document's updates into a snapshot and deletes them, thirty seconds after an
     * edit. The feed read the updates alone, so a reader away longer than that was never told the
     * document had changed (2026-12-14). The snapshot's `through_seq` stands in for what it folded.
     */
    it("still reports a document whose updates were folded into a snapshot", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const page = await service.create(owner.id, {
            type: "document",
            parentId: root.id,
            title: "compacted while away",
            icon: null,
            config: null
        });
        const before = await feed.now();
        await app.server.contentWriter.write(owner.id, page.id, "document", "Written, then folded.", "replace");

        // What `compactIntoSnapshot` leaves behind: one snapshot naming the highest update it folded,
        // and none of the updates.
        await db.execute(sql`
            insert into crdt_snapshot (id, container_id, doc_kind, payload, version, through_seq)
            select ${uuidv7()}::uuid, container_id, doc_kind, decode('', 'hex'), decode('', 'hex'), max(seq)
            from crdt_update where container_id = ${page.id}::uuid and doc_kind = 'content'
            group by container_id, doc_kind
        `);
        await db.execute(sql`delete from crdt_update where container_id = ${page.id}::uuid`);

        const changes = await feed.since(owner.id, before, 500);
        expect(changes.documents.some((doc) => doc.containerId === page.id && doc.kind === "content")).toBe(true);
    });

    /** A feed is not a way round the ACL: it says what changed, of what this account may see. */
    it("does not report somebody else's containers", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const before = await feed.now();
        const mine = await folder(root.id, "private");

        const theirs = await feed.since(stranger.id, before, 500);
        expect(theirs.rows.map((row) => row.container.id)).not.toContain(mine.id);
        // And the watermark still moved, or an account that can read none of a busy instance would
        // never get past it.
        expect(theirs.watermark).toBeGreaterThanOrEqual(await revOf(mine.id));
    });

    /*
     * ---------------------------------------------------------------------------------------------
     * The feed carries rows (ADR 0103).
     *
     * It used to carry `{id, parentId, deletedAt, rev}`, and that is the whole reason a *walk*
     * existed: a reader was told which containers had moved and had to fetch each one back, four
     * requests apiece. What is asserted below is the two things that made the four fields safe and
     * have to stay true of a whole row — that it is the **same** DTO the single route answers, and
     * that `permission` is the **reader's** rather than the container's.
     * ---------------------------------------------------------------------------------------------
     */

    it("carries the container itself, exactly as its own route would answer it", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const made = await folder(root.id, "carried whole");
        const changes = await feed.since(owner.id, (await revOf(made.id)) - 1, 500);
        const entry = changes.rows.find((row) => row.container.id === made.id);
        expect(entry).toBeDefined();
        // Field for field against `containers.get`, which is what `GET /api/containers/:id` answers.
        // A drift here is a copy that disagrees with the server it was filled from.
        expect(entry!.container).toEqual(await service.get(owner.id, made.id));
    });

    /**
     * And the source's own dates with it. They were not read, so every catch-up row said `null` and
     * overwrote the dates a live row had carried: mail and chat drawn in the mirror's order, not the
     * sender's, after every reconnect (2026-12-14).
     */
    it("carries the source's own dates, as its own route would", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const made = await service.create(owner.id, {
            type: "directory",
            parentId: root.id,
            title: "sent in March",
            icon: null,
            config: null,
            sourceCreatedAt: "2026-03-02T09:14:00.000Z",
            sourceUpdatedAt: "2026-03-03T10:00:00.000Z"
        });
        const changes = await feed.since(owner.id, (await revOf(made.id)) - 1, 500);
        const entry = changes.rows.find((row) => row.container.id === made.id);
        expect(entry!.container.sourceCreatedAt).toBe("2026-03-02T09:14:00.000Z");
        expect(entry!.container).toEqual(await service.get(owner.id, made.id));
    });

    /**
     * `hasChildren` is the field the feed has no business guessing at: a container that claims none
     * and has some draws no expander, and the folder cannot be opened. Shared with the service rather
     * than reimplemented, and this is what says so.
     */
    it("answers hasChildren truthfully for a container that has some", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const parent = await folder(root.id, "a parent");
        const child = await folder(parent.id, "a child");
        const changes = await feed.since(owner.id, (await revOf(parent.id)) - 1, 500);
        const entry = changes.rows.find((row) => row.container.id === parent.id);
        // The parent's own row moved too — creating a child touches it — and it must now say so.
        if (entry) {
            expect(entry.container.hasChildren).toBe(true);
        }
        expect(changes.rows.find((row) => row.container.id === child.id)?.container.hasChildren).toBe(false);
    });

    /**
     * **`permission` belongs to the reader, not to the container**, which is the one field of the DTO
     * that cannot be resolved once and broadcast. Two accounts reading the same container over the
     * same feed must be told different things.
     */
    it("tells each reader their own permission for the same container", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const shared = await folder(root.id, "shared out");
        await app.server.sharing.share(owner.id, shared.id, [{ subjectId: stranger.id, level: "view" }]);
        // The rev immediately below this container's own, rather than `feed.now()`: the clock holds
        // back by the settle scan, which on an instance with any churn on it is thousands of revisions
        // and turns "just before what I did" into "somewhere in the recent past".
        const before = (await revOf(shared.id)) - 1;

        const mine = await feed.since(owner.id, before, 500);
        expect(mine.rows.find((row) => row.container.id === shared.id)?.container.permission).toBe("admin");

        const theirs = await feed.since(stranger.id, before, 500);
        expect(theirs.rows.find((row) => row.container.id === shared.id)?.container.permission).toBe("view");
    });

    /**
     * **A feed of rows is still not a first copy**, and this is the measurement that says so.
     *
     * Carrying the row was supposed to make `since=0` the answer for a reader holding nothing. It is
     * not, and the reason is that the scan is over the **instance's clock** while the filter is over
     * *this account*: `since` takes the next `limit` revisions that exist and then asks which of them
     * this user may see. On the development instance — 58,595 containers, a clock past 620,000 — a new
     * account paging from zero at 500 a page walks more than a thousand pages of other people's churn
     * to reach its own three containers, doing a recursive ACL walk over 500 ids each time.
     *
     * So the first copy still needs a walk scoped to what the reader can read, and the feed is what
     * keeps it current afterwards. That is the next piece of work, not a defect in this one.
     */
    it("pages the whole instance clock from zero, not just this account's containers", async () => {
        /*
         * **The churn is made here rather than assumed.**
         *
         * This read `since(owner, 0, 500)` and expected the first page to fall short of a container
         * created a moment earlier — which is only true on an instance that already has five hundred
         * revisions of somebody else's history behind it. That was true of the development database
         * and false of a fresh one, so the property this test names went from proven to unprovable
         * depending on which machine ran it, and the failure it gave was `expected 1256 to be less
         * than 1256`, which says nothing about the design at all.
         *
         * Eight rows and a page of four say the same thing as six hundred and a page of five hundred:
         * the scan is over the clock and the filter is over the account, so a reader holding nothing
         * pages other people's revisions to reach its own.
         */
        const theirs = await service.ensureUserRoot(stranger.id);
        for (let index = 0; index < 8; index += 1) {
            await service.create(stranger.id, {
                type: "directory",
                parentId: theirs.id,
                title: `churn ${index}`,
                icon: null,
                config: null
            });
        }

        const root = await service.ensureUserRoot(owner.id);
        const made = await folder(root.id, "from zero");

        const first = await feed.since(owner.id, 0, 4);
        // The watermark moves by the *scan*, not by what survived the filter — which is the property
        // that stops a quiet account getting stuck behind a busy region, and equally the reason this
        // is an expensive way to arrive at a first copy.
        expect(first.watermark).toBeGreaterThan(0);
        expect(first.watermark).toBeLessThan(await revOf(made.id));
        // Nothing of this account's in the first page, on an instance with any history at all.
        expect(first.rows.map((row) => row.container.id)).not.toContain(made.id);
    });

    /**
     * Truncation, and the watermark that goes with it: the answer names the point it actually reached,
     * so nothing between there and the end is skipped when the reader comes back.
     */
    it("says when it was cut short, and stops the watermark where the answer stops", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const before = await feed.now();
        const made: string[] = [];
        for (let n = 0; n < 4; n += 1) {
            made.push((await folder(root.id, `batch ${n}`)).id);
        }

        const changes = await feed.since(owner.id, before, 2);
        expect(changes.complete).toBe(false);
        expect(changes.rows.length).toBeLessThanOrEqual(2);

        // Reading on from where it stopped reaches the rest, with nothing in between lost.
        const rest = await feed.since(owner.id, changes.watermark, 500);
        const together = new Set([...changes.rows, ...rest.rows].map((row) => row.container.id));
        for (const id of made) {
            expect(together.has(id)).toBe(true);
        }
    });
});

/**
 * The first copy (ADR 0103), which is the half the feed is not.
 *
 * The thing worth testing is not that it returns rows — it is that the set it returns is **the set
 * the guard would say yes to**. It reaches that set by descending from the containers this account
 * owns or was granted, where the guard reaches its answer by climbing from a candidate to a root; two
 * directions over one rule, and if they ever disagree this one is wrong. So the assertions below are
 * mostly comparisons against `filterReadable`.
 */
describe("the first copy", () => {
    /**
     * The denominator a copy in progress otherwise does not have (2026-09-09).
     *
     * Every other number on a first copy counts what has already arrived, so a progress bar built
     * from them reads `N of N` from the first page. This is the size of the job, and it is free:
     * `readableSet` is materialised in full to take a page out of it.
     */
    it("says how many containers the reader can read, and counts the same set the pages come from", async () => {
        const root = await service.ensureUserRoot(owner.id);
        await folder(root.id, "one");
        await folder(root.id, "two");

        // A page small enough to force paging, so the total cannot be "what happened to be on this page".
        const first = await feed.firstCopy(owner.id, undefined, 1);
        expect(first.total).toBeGreaterThanOrEqual(3);
        expect(first.rows.length).toBe(1);
        expect(first.nextCursor).not.toBeNull();

        // Walk the whole thing and count: the total is the size of the set the pages are slices of.
        let seen = first.rows.length;
        let after = first.nextCursor ?? undefined;
        while (after) {
            const page = await feed.firstCopy(owner.id, after, 1);
            expect(page.total).toBe(first.total);
            seen += page.rows.length;
            after = page.nextCursor ?? undefined;
        }
        expect(seen).toBe(first.total);
    });

    it("is a total about the reader, not about the instance", async () => {
        const root = await service.ensureUserRoot(owner.id);
        await folder(root.id, "mine");

        const ours = await feed.firstCopy(owner.id, undefined, 500);
        const theirs = await feed.firstCopy(stranger.id, undefined, 500);
        expect(ours.total).toBeGreaterThan(theirs.total ?? 0);
    });

    it("is scoped to the reader, and a stranger's copy holds none of it", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const mine = await folder(root.id, "mine");

        const theirs = await feed.firstCopy(stranger.id, undefined, 500);
        expect(theirs.rows.map((row) => row.id)).not.toContain(mine.id);

        const ours = await feed.firstCopy(owner.id, undefined, 500);
        expect(ours.rows.map((row) => row.id)).toContain(mine.id);
    });

    it("agrees with the guard about every row it returns, and about the ones it leaves out", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const kept = await folder(root.id, "kept");
        const trashed = await folder(root.id, "trashed");
        await service.remove(owner.id, trashed.id);

        const copy = await feed.firstCopy(owner.id, undefined, 1000);
        const ids = copy.rows.map((row) => row.id);

        // Everything it offered, the guard also allows. This is the direction that matters: a row
        // here that the guard would refuse is a leak.
        const readable = await app.server.aclService.filterReadable(owner.id, ids);
        expect([...readable].sort()).toEqual([...ids].sort());

        expect(ids).toContain(kept.id);
        // The trash is not part of a first copy: it is what this account can *open*, and a restore
        // bumps `rev`, so anything coming back arrives on the feed as an ordinary change.
        expect(ids).not.toContain(trashed.id);
    });

    it("carries a shared subtree, at the level it was shared with", async () => {
        const theirRoot = await app.server.containerService.ensureUserRoot(stranger.id);
        const shared = await service.create(stranger.id, {
            type: "directory",
            parentId: theirRoot.id,
            title: "shared with me",
            icon: null,
            config: null
        });
        const inside = await service.create(stranger.id, {
            type: "directory",
            parentId: shared.id,
            title: "and its contents",
            icon: null,
            config: null
        });
        await app.server.sharing.share(stranger.id, shared.id, [{ subjectId: owner.id, level: "edit" }]);

        const copy = await feed.firstCopy(owner.id, undefined, 1000);
        const byId = new Map(copy.rows.map((row) => [row.id, row]));

        // Both, because readability is inherited down the tree — which is exactly why this walks
        // downwards from a grant rather than listing the grants.
        expect(byId.get(shared.id)?.permission).toBe("edit");
        expect(byId.get(inside.id)?.permission).toBe("edit");
        // And the grantor's own root is not swept in with it: a grant reaches down, never up.
        expect(byId.has(theirRoot.id)).toBe(false);
    });

    it("pages the whole set exactly once, whatever the page size", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const holder = await folder(root.id, "a level to page");
        for (let index = 0; index < 5; index += 1) {
            await folder(holder.id, `page me ${index}`);
        }

        const whole = await feed.firstCopy(owner.id, undefined, 1000);
        expect(whole.nextCursor).toBeNull();

        const walked: string[] = [];
        let after: string | undefined;
        for (let guard = 0; guard < 200; guard += 1) {
            const page: FirstCopy = await feed.firstCopy(owner.id, after, 2);
            walked.push(...page.rows.map((row) => row.id));
            if (page.nextCursor === null) {
                break;
            }
            after = page.nextCursor;
        }
        // No gap, no repeat, same order — the property a keyset either has or does not.
        expect(walked).toEqual(whole.rows.map((row) => row.id));
        expect(new Set(walked).size).toBe(walked.length);
    });

    it("derives the readable set once for a whole copy, not once per page", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const holder = await folder(root.id, "a level to count descents over");
        for (let index = 0; index < 5; index += 1) {
            await folder(holder.id, `count me ${index}`);
        }

        // The descent is the only thing `firstCopy` puts in a transaction, which is what makes this
        // countable without reaching into the query text. Put the derivation back inside the page and
        // this is one per page instead of one for the copy.
        const descents = vi.spyOn(db, "transaction");
        try {
            let after: string | undefined;
            let pages = 0;
            for (let guard = 0; guard < 200; guard += 1) {
                const page: FirstCopy = await feed.firstCopy(owner.id, after, 2);
                pages += 1;
                if (page.nextCursor === null) {
                    break;
                }
                after = page.nextCursor;
            }
            expect(pages).toBeGreaterThan(2);
            expect(descents).toHaveBeenCalledTimes(1);
        } finally {
            descents.mockRestore();
        }
    });

    it("holds the set still for the length of a copy, and starts again from the first page", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const holder = await folder(root.id, "a level that grows mid-copy");
        for (let index = 0; index < 5; index += 1) {
            await folder(holder.id, `steady ${index}`);
        }

        const first = await feed.firstCopy(owner.id, undefined, 2);
        expect(first.nextCursor).not.toBeNull();

        // Created between two pages of a copy in progress. It must not appear in the rest of it: the
        // reader kept the clock from the first page, so this container is the feed's to report, and a
        // page that slipped it in silently would hand over a row nothing ever mentions again.
        const during = await folder(holder.id, "appeared mid-copy");

        const rest: string[] = [];
        let after: string | undefined = first.nextCursor ?? undefined;
        for (let guard = 0; guard < 200 && after; guard += 1) {
            const page: FirstCopy = await feed.firstCopy(owner.id, after, 2);
            rest.push(...page.rows.map((row) => row.id));
            after = page.nextCursor ?? undefined;
        }
        expect(rest).not.toContain(during.id);
        expect((await feed.since(owner.id, first.now, 500)).rows.map((row) => row.container.id)).toContain(during.id);

        // And a copy that begins again gets the instance as it is now, not as it was.
        const restarted: string[] = [];
        let cursor: string | undefined;
        for (let guard = 0; guard < 200; guard += 1) {
            const page: FirstCopy = await feed.firstCopy(owner.id, cursor, 2);
            restarted.push(...page.rows.map((row) => row.id));
            if (page.nextCursor === null) {
                break;
            }
            cursor = page.nextCursor;
        }
        expect(restarted).toContain(during.id);
    });

    it("hands back a watermark from before the page, so a change during the copy is repeated rather than lost", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const page = await feed.firstCopy(owner.id, undefined, 500);

        // Made *after* the copy read its clock. A reader that kept this watermark asks the feed from
        // it and is told about this container; one that had taken the clock afterwards would not be.
        const later = await folder(root.id, "made during the copy");
        const caught = await feed.since(owner.id, page.now, 500);
        expect(caught.rows.map((row) => row.container.id)).toContain(later.id);
    });
});

/**
 * **A copy answers with the grants that hold now, not the ones it started with** (M1, the
 * 2026-09-08 protocol review).
 *
 * A first copy's readable set is derived once and held between its pages, which is what makes the
 * copy proportional to what somebody can read (ADR 0103). It is therefore a set that can go stale
 * mid-copy, and one way of going stale matters: a grant revoked between two pages. The permission
 * lookup runs per page and already knew — the row was sent anyway, with `permission` defaulted to
 * `"view"`, so somebody removing a person from a share was told it was done while that person's copy
 * went on being handed rows.
 */
describe("a share revoked while a copy is running", () => {
    it("stops sending what the reader may no longer read, rather than inventing a permission", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const shared = await folder(root.id, "shared, then not");
        const inside = await folder(shared.id, "and what was in it");
        await app.server.sharing.share(owner.id, shared.id, [{ subjectId: stranger.id, level: "view" }]);

        // One row at a time, so there is a "between two pages" to revoke in. The first page is what
        // derives the set the rest of the copy is served from.
        const first = await feed.firstCopy(stranger.id, undefined, 1);
        expect(first.nextCursor).not.toBeNull();

        // Removing the last person from the dialog is this: the grants for that container, replaced
        // with none.
        await app.server.sharing.share(owner.id, shared.id, []);

        const rest: string[] = [];
        let after = first.nextCursor;
        while (after) {
            const page = await feed.firstCopy(stranger.id, after, 1);
            rest.push(...page.rows.map((row) => row.id));
            after = page.nextCursor;
        }

        expect(rest).not.toContain(shared.id);
        // The whole subtree, because the grant that reached the child was the one on its parent.
        expect(rest).not.toContain(inside.id);
    });

    it("still pages to the end of what is left, rather than stopping at the gap", async () => {
        // The other half. Filtering a page can leave it short or empty, and a short page is a page:
        // the cursor is a position in an id-ordered set and not a count of what came back. A reader
        // that ended on the first empty one would lose everything after a revoked share.
        const theirs = await service.ensureUserRoot(stranger.id);
        const root = await service.ensureUserRoot(owner.id);
        const shared = await folder(root.id, "shared out, revoked mid-copy");
        await app.server.sharing.share(owner.id, shared.id, [{ subjectId: stranger.id, level: "view" }]);
        const afterwards = await folder(root.id, "shared out, and kept");
        await app.server.sharing.share(owner.id, afterwards.id, [{ subjectId: stranger.id, level: "view" }]);

        const first = await feed.firstCopy(stranger.id, undefined, 1);
        await app.server.sharing.share(owner.id, shared.id, []);

        const seen = first.rows.map((row) => row.id);
        let after = first.nextCursor;
        while (after) {
            const page = await feed.firstCopy(stranger.id, after, 1);
            seen.push(...page.rows.map((row) => row.id));
            after = page.nextCursor;
        }

        expect(seen).not.toContain(shared.id);
        // Ids are uuidv7, so the one granted *after* the revoked container sorts after it: reaching
        // this one means the copy carried on past the hole rather than ending at it.
        expect(seen).toContain(afterwards.id);
        expect(seen).toContain(theirs.id);
    });
});
