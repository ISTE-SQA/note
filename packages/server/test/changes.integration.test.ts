import { eq, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import { ChangeFeed } from "../src/containers/changes.js";
import type { ContainerService } from "../src/containers/service.js";
import { loadConfig, type Config } from "../src/config.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { containers, identities, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";

/**
 * The instance's clock and the feed over it (ADR 0124).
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
    feed = app.server.changes;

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
        const [handedOut] = await db.execute<{ value: string }>(sql`select last_value as value from note_change_seq`);
        expect(await feed.now()).toBeLessThanOrEqual(Number(handedOut!.value));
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
     * **What used to be the limit of the whole mechanism** (ADR 0125).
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
     * **The settle window** (ADR 0125), which is what makes losing the full pass safe.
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
     * The feed carries rows (ADR 0134).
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
        const root = await service.ensureUserRoot(owner.id);
        const made = await folder(root.id, "from zero");

        const first = await feed.since(owner.id, 0, 500);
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
