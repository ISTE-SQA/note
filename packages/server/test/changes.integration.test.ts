import { eq, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import type { ChangeFeed } from "../src/containers/changes.js";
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
        await db.execute(sql`delete from container where owner_id in ${ids}`);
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
        const ids = changes.rows.map((row) => row.id);
        expect(ids).toContain(made.id);
        expect(changes.complete).toBe(true);
        expect(changes.watermark).toBeGreaterThanOrEqual(await revOf(made.id));

        // And asking again from the new watermark reports nothing at all, which is the point of it.
        const second = await feed.since(owner.id, changes.watermark, 500);
        expect(second.rows.map((row) => row.id)).not.toContain(made.id);
    });

    it("reports a container going to the trash, so a copy can drop it", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const doomed = await folder(root.id, "about to go");
        const before = await feed.now();
        await service.remove(owner.id, doomed.id);

        const changes = await feed.since(owner.id, before, 500);
        const entry = changes.rows.find((row) => row.id === doomed.id);
        expect(entry).toBeDefined();
        expect(entry!.deletedAt).not.toBeNull();
    });

    /**
     * The limit of the whole mechanism, pinned so nobody builds on the wrong belief. A row deleted
     * outright is not there to carry a `rev`, so no feed can mention it — which is why the walk still
     * does a full pass, and why the trash matters: it turns almost every deletion into a *reportable*
     * one.
     */
    it("cannot report a container that was deleted outright", async () => {
        const root = await service.ensureUserRoot(owner.id);
        const gone = await folder(root.id, "purged");
        await service.remove(owner.id, gone.id);
        const before = await feed.now();
        await service.purgeSubtree(gone.id);

        const changes = await feed.since(owner.id, before, 500);
        expect(changes.rows.map((row) => row.id)).not.toContain(gone.id);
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
        expect(theirs.rows.map((row) => row.id)).not.toContain(mine.id);
        // And the watermark still moved, or an account that can read none of a busy instance would
        // never get past it.
        expect(theirs.watermark).toBeGreaterThanOrEqual(await revOf(mine.id));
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
        const together = new Set([...changes.rows, ...rest.rows].map((row) => row.id));
        for (const id of made) {
            expect(together.has(id)).toBe(true);
        }
    });
});
