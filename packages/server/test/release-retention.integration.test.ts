import { eq, inArray, sql } from "drizzle-orm";
import { Readable } from "node:stream";
import { createHash, randomBytes } from "node:crypto";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BlobStorage } from "../src/blobs/storage.js";
import { loadConfig, type Config } from "../src/config.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { desktopReleases, users } from "../src/db/schema.js";
import pino from "pino";
import { ReleaseService, releaseKey } from "../src/releases/service.js";

/**
 * Only the newest installer per platform is kept (ADR 0181).
 *
 * Against the real bucket, because the whole of what this does is delete objects out of one and a
 * double would prove only that the code calls a method. The development instance reached 5.06 GiB of
 * release artefacts against 12 MB of everything users had uploaded, which is what this exists to stop.
 */
const prefix = `rel-${Date.now()}`;
const publisher = { id: uuidv7(), email: `${prefix}@example.test` };

let config: Config;
let db: Database;
let close: () => Promise<void>;
let storage: BlobStorage;
let releases: ReleaseService;

/** An artefact, and the channel file electron-builder would have written beside it. */
function artefact(version: string, fileName: string, bytes: Buffer) {
    const sha512 = createHash("sha512").update(bytes).digest("base64");
    return {
        version,
        platform: "linux-x64" as const,
        fileName,
        size: bytes.byteLength,
        contentType: "application/octet-stream",
        channelFile: `version: ${version}\npath: ${fileName}\nsha512: ${sha512}\n`,
        nativeContract: 1,
        body: Readable.from([bytes]),
        publishedBy: publisher.id
    };
}

beforeAll(async () => {
    config = loadConfig({
        ...process.env,
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        AUTH_SECRET: "test-secret-that-is-long-enough-for-the-checks",
        DATABASE_URL: process.env.DATABASE_URL ?? "postgres://note:note@127.0.0.1:5432/note",
        REDIS_URL: "redis://127.0.0.1:6399",
        S3_ACCESS_KEY_ID: process.env.S3_ACCESS_KEY_ID ?? "noteaccess",
        S3_SECRET_ACCESS_KEY: process.env.S3_SECRET_ACCESS_KEY ?? "notesecret"
    } as NodeJS.ProcessEnv);

    const owned = createDatabase(config);
    db = owned.db;
    close = owned.close;
    const log = pino({ level: "silent" });
    storage = new BlobStorage(config, log);
    await storage.ensureBucket();
    releases = new ReleaseService(db, storage, config, log);

    await db.insert(users).values({
        id: publisher.id,
        email: publisher.email,
        displayName: publisher.email,
        role: "admin"
    });
});

afterAll(async () => {
    if (db) {
        const mine = await db.select().from(desktopReleases).where(eq(desktopReleases.publishedBy, publisher.id));
        for (const row of mine) {
            await storage.delete(releaseKey(row.version, row.platform, row.fileName)).catch(() => undefined);
        }
        if (mine.length > 0) {
            await db.delete(desktopReleases).where(
                inArray(
                    desktopReleases.id,
                    mine.map((row) => row.id)
                )
            );
        }
        await db.execute(sql`delete from "user" where id = ${publisher.id}`);
    }
    storage?.close();
    await close?.();
});

describe("publishing a desktop release", () => {
    it("keeps only the newest per platform, and takes the older artefact with it", async () => {
        const first = randomBytes(2048);
        const second = randomBytes(2048);

        await releases.publish(artefact(`${prefix}.1`, `Note-${prefix}.1.AppImage`, first));
        const firstKey = releaseKey(`${prefix}.1`, "linux-x64", `Note-${prefix}.1.AppImage`);
        expect(await storage.head(firstKey)).toBeDefined();

        await releases.publish(artefact(`${prefix}.2`, `Note-${prefix}.2.AppImage`, second));
        const secondKey = releaseKey(`${prefix}.2`, "linux-x64", `Note-${prefix}.2.AppImage`);

        // The row and the object both go. A row without its object is a download that 404s; an object
        // without its row is billed for ever with nothing left that knows its key.
        expect(await storage.head(firstKey)).toBeUndefined();
        expect(await storage.head(secondKey)).toBeDefined();

        const rows = await db.select().from(desktopReleases).where(eq(desktopReleases.publishedBy, publisher.id));
        expect(rows.map((row) => row.version)).toEqual([`${prefix}.2`]);

        // And what everything actually asks for is unchanged.
        const latest = await releases.latestFor("linux-x64");
        expect(latest?.version).toBe(`${prefix}.2`);
        const opened = await releases.open("linux-x64", `Note-${prefix}.2.AppImage`);
        expect(opened.size).toBe(second.byteLength);
        opened.body.destroy();
    });

    it("drops the old artefact when re-publishing a version renames it", async () => {
        // The case the row cannot recover from on its own: the upsert is keyed by (version, platform),
        // so the second publish overwrites the only record of the first file's name.
        const version = `${prefix}.3`;
        await releases.publish(artefact(version, `Note-${version}-a.AppImage`, randomBytes(2048)));
        const renamed = randomBytes(2048);
        await releases.publish(artefact(version, `Note-${version}-b.AppImage`, renamed));

        expect(await storage.head(releaseKey(version, "linux-x64", `Note-${version}-a.AppImage`))).toBeUndefined();
        expect(await storage.head(releaseKey(version, "linux-x64", `Note-${version}-b.AppImage`))).toBeDefined();
    });

    it("leaves another platform's release alone", async () => {
        const windows = randomBytes(2048);
        const built = artefact(`${prefix}.4`, `Note-Setup-${prefix}.4.exe`, windows);
        await releases.publish({ ...built, platform: "win-x64" });
        const windowsKey = releaseKey(`${prefix}.4`, "win-x64", `Note-Setup-${prefix}.4.exe`);

        await releases.publish(artefact(`${prefix}.5`, `Note-${prefix}.5.AppImage`, randomBytes(2048)));

        // Pruning is per platform: a Linux publish must not take the Windows installer with it.
        expect(await storage.head(windowsKey)).toBeDefined();
        expect((await releases.latestFor("win-x64"))?.version).toBe(`${prefix}.4`);
    });
});
