import { decode } from "@note/compression";
import type { Blob, UploadTicket } from "@note/protocol";
import { eq, inArray, isNull, sql } from "drizzle-orm";
import { createHash, randomBytes } from "node:crypto";
import { PassThrough } from "node:stream";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import { BlobService } from "../src/blobs/service.js";
import { BlobStorage, uploadPrefix, uploadStartedAt } from "../src/blobs/storage.js";
import { loadConfig, type Config } from "../src/config.js";
import { AclService } from "../src/containers/acl.js";
import type { ContainerService } from "../src/containers/service.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { blobReferences, blobs, containers, identities, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";

/**
 * The upload path end to end (ADR 0005): a ticket, a PUT straight to the bucket, and a confirmation
 * during which the platform reads the object back and hashes it itself. The bucket is the real rustfs
 * from `infra/docker-compose.yaml`, because presigning and the digest check are the two things a fake
 * would get wrong most convincingly.
 *
 * Redis is deliberately pointed at a closed port so the queue degrades to running jobs in this process
 * (ADR 0006): `jobs.idle()` then means "extraction has finished" rather than "probably".
 */
const prefix = `blob-${Date.now()}`;
const password = "test-password-not-secret";

let config: Config;
let app: App;
let db: Database;
let close: () => Promise<void>;
let acl: AclService;
let containerService: ContainerService;

const owner = { id: uuidv7(), email: `${prefix}-owner@example.test`, token: "" };
const viewer = { id: uuidv7(), email: `${prefix}-viewer@example.test`, token: "" };
const stranger = { id: uuidv7(), email: `${prefix}-stranger@example.test`, token: "" };
let rootId = "";
let folderA = "";
let folderB = "";
let sortKey = 0;
/** Blobs this suite did not create, stamped so its instance-wide sweeps cannot reach them. */
let notOurs: string[] = [];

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

async function newContainer(title: string): Promise<string> {
    const id = uuidv7();
    sortKey += 1;
    await db.insert(containers).values({
        id,
        type: "directory",
        pluginId: "note.core",
        parentId: rootId,
        rootId,
        sortKey: `a${sortKey}`,
        title,
        ownerId: owner.id
    });
    return id;
}

const digestOf = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/**
 * A one-page PDF with a single line of text in it, assembled by hand with a correct cross-reference
 * table. Small enough to keep in the test, and real enough that pdfjs parses it the way it parses
 * anything else.
 */
function tinyPdf(text: string): Uint8Array {
    const stream = `BT /F1 18 Tf 20 100 Td (${text}) Tj ET\n`;
    const objects = [
        "<</Type/Catalog/Pages 2 0 R>>",
        "<</Type/Pages/Kids[3 0 R]/Count 1>>",
        "<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>",
        `<</Length ${stream.length}>>stream\n${stream}endstream`,
        "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>"
    ];
    let pdf = "%PDF-1.4\n";
    const offsets: number[] = [];
    objects.forEach((body, index) => {
        offsets.push(pdf.length);
        pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
    });
    const startxref = pdf.length;
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (const offset of offsets) {
        pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
    }
    pdf += `trailer\n<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${startxref}\n%%EOF\n`;
    return new TextEncoder().encode(pdf);
}

async function requestTicket(
    token: string,
    containerId: string,
    bytes: Uint8Array,
    contentType: string,
    role = "content"
) {
    return app.server.inject({
        method: "POST",
        url: "/api/blobs",
        headers: auth(token),
        payload: { containerId, sha256: digestOf(bytes), size: bytes.byteLength, contentType, role }
    });
}

/**
 * The PUT the browser would do — to the platform, which is the only thing that ever addresses the
 * store (ADR 0005). `inject` rather than `fetch`, like every other request in this suite.
 */
async function putBytes(ticket: UploadTicket, containerId: string, token: string, bytes: Uint8Array) {
    const upload = ticket.upload!;
    return app.server.inject({
        method: "PUT",
        url: `${upload.url}?containerId=${containerId}`,
        headers: { ...auth(token), ...upload.headers },
        payload: Buffer.from(bytes)
    });
}

/** Both steps, for the tests that are about something other than the two steps. */
async function upload(
    token: string,
    containerId: string,
    bytes: Uint8Array,
    contentType: string,
    role = "content"
): Promise<Blob> {
    const ticketResponse = await requestTicket(token, containerId, bytes, contentType, role);
    expect(ticketResponse.statusCode).toBe(201);
    const ticket = ticketResponse.json() as UploadTicket;
    if (!ticket.upload) {
        // Deduplicated: the instance already had these bytes and the reference is recorded.
        return ticket.blob;
    }
    const stored = await putBytes(ticket, containerId, token, bytes);
    expect(stored.statusCode).toBe(200);
    return stored.json() as Blob;
}

async function blobRow(blobId: string) {
    const [row] = await db.select().from(blobs).where(eq(blobs.id, blobId)).limit(1);
    return row;
}

/** Pushes a blob's clock past the collector's grace period without waiting a day for it. */
async function backdate(blobId: string): Promise<void> {
    await db
        .update(blobs)
        .set({ updatedAt: sql`now() - interval '48 hours'` })
        .where(eq(blobs.id, blobId));
}

beforeAll(async () => {
    config = loadConfig({
        ...process.env,
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        AUTH_SECRET: "test-secret-that-is-long-enough-for-the-checks",
        DATABASE_URL: process.env.DATABASE_URL ?? "postgres://note:note@127.0.0.1:5432/note",
        // Nothing listens here, so `BullJobs.connect` falls back to in-process jobs immediately.
        REDIS_URL: "redis://127.0.0.1:6399",
        // Off by default, because a server of the previous version cannot read a compacted object
        // and a rollout runs both at once (ADR 0005). This suite is the thing that tests it.
        BLOB_COMPACTION_ENABLED: "true",
        S3_ACCESS_KEY_ID: process.env.S3_ACCESS_KEY_ID ?? "noteaccess",
        S3_SECRET_ACCESS_KEY: process.env.S3_SECRET_ACCESS_KEY ?? "notesecret"
    } as NodeJS.ProcessEnv);

    const owned = createDatabase(config);
    db = owned.db;
    close = owned.close;
    app = await buildApp(config, { db });
    acl = new AclService(db);
    containerService = app.server.containerService;

    for (const user of [owner, viewer, stranger]) {
        await createUser(user);
    }
    owner.token = await login(owner);
    viewer.token = await login(viewer);
    stranger.token = await login(stranger);

    rootId = (await containerService.ensureUserRoot(owner.id)).id;
    folderA = await newContainer("Quarterly report.pdf");
    folderB = await newContainer("Second home");
    await acl.replaceGrants(folderA, owner.id, [{ subjectType: "user", subjectId: viewer.id, level: "view" }]);

    /*
     * Compaction is an instance-wide sweep, and this suite shares its database with the development
     * instance. Left alone it compacts *that instance's* files — 195 of them, the first time this was
     * run — which is silent until something reads one through a server that predates `encoding` and
     * gets a zstd frame served as a PDF.
     *
     * So every blob that already exists is stamped as considered, and `afterAll` puts the stamps back.
     * The suite's sweeps then see only what the suite made. This is the same shape as `backdate`
     * above: make your own rows the eligible ones rather than hoping a global sweep is harmless.
     *
     * Safe because `fileParallelism` is off — see `vitest.config.ts`, which explains at length why.
     *
     * The ids are held here rather than in a temporary table, which was the first attempt and does
     * not work: a temporary table belongs to one connection and this pool hands out several, so the
     * restore ran somewhere the table did not exist and quietly did nothing.
     */
    notOurs = (await db.select({ id: blobs.id }).from(blobs).where(isNull(blobs.compactedAt))).map((row) => row.id);
    if (notOurs.length > 0) {
        await db.update(blobs).set({ compactedAt: new Date() }).where(inArray(blobs.id, notOurs));
    }
});

afterAll(async () => {
    if (db) {
        const ids = sql`(select id from "user" where email like ${`${prefix}%`})`;
        const mine = await db
            .select({ id: blobs.id, storageKey: blobs.storageKey, supersededKey: blobs.supersededKey })
            .from(blobs)
            .where(inArray(blobs.uploadedBy, [owner.id, viewer.id, stranger.id]));
        for (const row of mine) {
            await app?.server.blobStorage.delete(row.storageKey).catch(() => undefined);
            // A compacted blob has two objects until the collector has been past, and the row is
            // about to go — so this is the last moment anything can name the one it replaced.
            if (row.supersededKey) {
                await app?.server.blobStorage.delete(row.supersededKey).catch(() => undefined);
            }
        }
        if (mine.length > 0) {
            await db.delete(blobs).where(
                inArray(
                    blobs.id,
                    mine.map((row) => row.id)
                )
            );
        }
        await db.execute(sql`delete from container where owner_id in ${ids}`);
        await db.execute(sql`delete from session where user_id in ${ids}`);
        await db.execute(sql`delete from identity where user_id in ${ids}`);
        await db.execute(sql`delete from "user" where email like ${`${prefix}%`}`);
        // The stamps this suite put on the instance's own blobs so its sweeps could not reach them.
        if (notOurs.length > 0) {
            await db.update(blobs).set({ compactedAt: null }).where(inArray(blobs.id, notOurs));
        }
    }
    await app?.close();
    await close?.();
});

describe("the two steps of an upload", () => {
    it("takes the bytes, verifies the digest on the way past, and extracts a PDF's text", async () => {
        const bytes = tinyPdf(`Hello from ${prefix}`);
        const ticketResponse = await requestTicket(owner.token, folderA, bytes, "application/pdf");
        expect(ticketResponse.statusCode).toBe(201);

        const ticket = ticketResponse.json() as UploadTicket;
        expect(ticket.blob.status).toBe("pending");
        expect(ticket.upload).not.toBeNull();
        expect(ticket.upload!.method).toBe("PUT");
        // A path on this origin, never a bucket URL (ADR 0005).
        expect(ticket.upload!.url).toBe(`/api/blobs/${ticket.blob.id}/content`);

        const stored = await putBytes(ticket, folderA, owner.token, bytes);
        expect(stored.statusCode).toBe(200);
        const blob = stored.json() as Blob;
        expect(blob.status).toBe("ready");
        // Counted as the bytes went past, rather than believed from the request.
        expect(blob.size).toBe(bytes.byteLength);
        expect(blob.contentType).toBe("application/pdf");

        await app.server.jobs.idle();
        const row = await blobRow(blob.id);
        expect(row?.refcount).toBe(1);
        expect(row?.extractionStatus).toBe("ready");
        expect(row?.extractedText).toContain(`Hello from ${prefix}`);
    });

    it("stores one object for the same bytes in two containers, after checking they are the same bytes", async () => {
        const bytes = tinyPdf(`Deduplicated ${prefix}`);
        const first = await upload(owner.token, folderA, bytes, "application/pdf");

        // A matching digest is a ticket, not an answer: the bytes are still asked for, because a
        // digest is a claim about a file and deduplication is a statement about one.
        const second = await requestTicket(owner.token, folderB, bytes, "application/pdf");
        expect(second.statusCode).toBe(201);
        const ticket = second.json() as UploadTicket;
        expect(ticket.upload).not.toBeNull();
        expect(ticket.blob.id).toBe(first.id);

        // Until they arrive, the second container has nothing.
        expect((await blobRow(first.id))?.refcount).toBe(1);
        const early = await app.server.inject({
            method: "GET",
            url: `/api/blobs/${first.id}/content?containerId=${folderB}`,
            headers: auth(owner.token)
        });
        expect(early.statusCode).toBe(404);

        const stored = await putBytes(ticket, folderB, owner.token, bytes);
        expect(stored.statusCode).toBe(200);

        // One object, two containers, and a count that says so.
        expect((await blobRow(first.id))?.refcount).toBe(2);
        const listed = await app.server.inject({
            method: "GET",
            url: `/api/containers/${folderB}/blobs`,
            headers: auth(owner.token)
        });
        expect(listed.statusCode).toBe(200);
        expect((listed.json() as Blob[]).map((blob) => blob.id)).toContain(first.id);
    });

    /**
     * **One blob, two roles, one entry** (2026-09-10).
     *
     * `blob_reference` is unique on `(blob, container, role)`, so a container holding the same bytes
     * as `content` and as `export` is two rows — and the listing, which names no roles, served the
     * blob twice. The reader that could not survive it is the desktop copy: it writes a listing into
     * a table keyed `(container, blob)` in one statement, Postgres refuses a conflict key that
     * appears twice, and the drain had already deleted the rows for every container in that batch.
     * A finished copy with no files in it, and a PDF that would not open on the machine holding it.
     *
     * Both shapes, because the copy walks the batched one and the shell asks the single one.
     */
    it("names a blob once in a listing, however many roles reach it", async () => {
        const bytes = tinyPdf(`Two roles ${prefix}`);
        const blob = await upload(owner.token, folderA, bytes, "application/pdf");
        /*
         * The second role, written the way the instance holds it rather than through a second upload:
         * `receiveUpload` verifies the role `claimOf` happens to return, so driving this through the
         * API twice verifies one row and leaves the other a claim — which is not the state on the dev
         * instance, where a RocketChat mirror's channels hold one blob as `content` and again as
         * `outbound`, both verified. The listing is what is under test, so it starts from that state.
         */
        await db.insert(blobReferences).values({
            id: uuidv7(),
            blobId: blob.id,
            containerId: folderA,
            role: "export",
            verified: true
        });

        const listed = await app.server.inject({
            method: "GET",
            url: `/api/containers/${folderA}/blobs`,
            headers: auth(owner.token)
        });
        expect(listed.statusCode).toBe(200);
        const ids = (listed.json() as Blob[]).map((row) => row.id);
        expect(ids.filter((id) => id === blob.id)).toEqual([blob.id]);

        const batched = await app.server.inject({
            method: "GET",
            url: `/api/containers/blobs?ids=${folderA}`,
            headers: auth(owner.token)
        });
        expect(batched.statusCode).toBe(200);
        const items = (batched.json() as { items: { id: string; blobs: Blob[] }[] }).items;
        const batchedIds = (items.find((item) => item.id === folderA)?.blobs ?? []).map((row) => row.id);
        expect(batchedIds.filter((id) => id === blob.id)).toEqual([blob.id]);
    });

    it("refuses bytes that are not the file the digest already names", async () => {
        const bytes = tinyPdf(`Collision ${prefix}`);
        const first = await upload(owner.token, folderA, bytes, "application/pdf");

        const ticketResponse = await requestTicket(owner.token, folderB, bytes, "application/pdf");
        const ticket = ticketResponse.json() as UploadTicket;
        expect(ticket.blob.id).toBe(first.id);

        // The ticket was issued for one file and something else was sent. A SHA-256 collision is not
        // something anybody has produced, and this is the check that means we would not have to care.
        const impostor = await app.server.inject({
            method: "PUT",
            url: `${ticket.upload!.url}?containerId=${folderB}`,
            headers: { ...auth(owner.token), "content-type": "application/pdf" },
            payload: Buffer.from(tinyPdf(`Something else ${prefix}`))
        });
        expect(impostor.statusCode).toBe(409);

        // The original is untouched, and the second container got nothing.
        expect((await blobRow(first.id))?.refcount).toBe(1);
        const denied = await app.server.inject({
            method: "GET",
            url: `/api/blobs/${first.id}/content?containerId=${folderB}`,
            headers: auth(owner.token)
        });
        expect(denied.statusCode).toBe(404);
    });

    it("refuses bytes for a blob this container was never issued a ticket for", async () => {
        const bytes = tinyPdf(`Ticketless ${prefix}`);
        const mine = await upload(owner.token, folderA, bytes, "application/pdf");

        // Knowing a blob id is not a claim on it. Without this the id alone would be enough to graft
        // somebody else's file onto a container of one's own and then read it.
        const grafted = await app.server.inject({
            method: "PUT",
            url: `/api/blobs/${mine.id}/content?containerId=${folderB}`,
            headers: { ...auth(owner.token), "content-type": "application/pdf" },
            payload: Buffer.from(bytes)
        });
        expect(grafted.statusCode).toBe(404);

        const denied = await app.server.inject({
            method: "GET",
            url: `/api/blobs/${mine.id}/content?containerId=${folderB}`,
            headers: auth(owner.token)
        });
        expect(denied.statusCode).toBe(404);
    });

    it("serves an uploaded page as bytes to save, never as a document to open", async () => {
        const html = new TextEncoder().encode("<html><body><script>alert(1)</script></body></html>");
        const blob = await upload(owner.token, folderA, html, "text/html");

        const served = await app.server.inject({
            method: "GET",
            url: `/api/blobs/${blob.id}/content?containerId=${folderA}`,
            headers: auth(owner.token)
        });
        expect(served.statusCode).toBe(200);
        // The uploader chose `text/html`; the response does not repeat it back. A page served inline
        // from this origin is same-site with the refresh cookie, which is one fetch from an access
        // token — so anything a browser is not trusted to render is an attachment of unknown bytes.
        expect(served.headers["content-type"]).toBe("application/octet-stream");
        expect(served.headers["content-disposition"]).toContain("attachment");
        expect(served.headers["content-security-policy"]).toBe("sandbox; default-src 'none'");
        expect(served.headers["x-content-type-options"]).toBe("nosniff");
    });

    it("still renders a picture inline, under the sandbox policy", async () => {
        // A one-pixel PNG. What the allowlist exists to keep working.
        const png = Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
            "base64"
        );
        const blob = await upload(owner.token, folderB, new Uint8Array(png), "image/png");

        const served = await app.server.inject({
            method: "GET",
            url: `/api/blobs/${blob.id}/content?containerId=${folderB}`,
            headers: auth(owner.token)
        });
        expect(served.statusCode).toBe(200);
        expect(served.headers["content-type"]).toBe("image/png");
        expect(served.headers["content-disposition"]).toContain("inline");
        expect(served.headers["content-security-policy"]).toBe("sandbox; default-src 'none'");
    });

    it("stores the bytes again when the store has lost the object a ready row names", async () => {
        const bytes = new TextEncoder().encode(`lost object ${prefix} ${Date.now()}`);
        const first = await upload(owner.token, folderA, bytes, "text/plain");
        expect(first.status).toBe("ready");
        // A bucket emptied by hand and a row left saying `ready`: the shape this guards against.
        const key = BlobStorage.key(digestOf(bytes));
        await app.server.blobStorage.delete(key);
        expect(await app.server.blobStorage.head(key)).toBeUndefined();

        // The same file again, from another container. This used to be a 500, and stayed one for
        // every later upload of the file: compared against nothing, and never written.
        const ticketResponse = await requestTicket(owner.token, folderB, bytes, "text/plain");
        expect(ticketResponse.statusCode).toBe(201);
        const ticket = ticketResponse.json() as UploadTicket;
        expect(ticket.upload).not.toBeNull();
        const stored = await putBytes(ticket, folderB, owner.token, bytes);
        expect(stored.statusCode).toBe(200);
        expect((stored.json() as Blob).id).toBe(first.id);
        expect(await app.server.blobStorage.head(key)).toBeDefined();

        const served = await app.server.inject({
            method: "GET",
            url: `/api/blobs/${first.id}/content?containerId=${folderB}`,
            headers: auth(owner.token)
        });
        expect(served.statusCode).toBe(200);
        expect(served.body).toBe(new TextDecoder().decode(bytes));
    });

    it("refuses a file larger than the upload limit", async () => {
        const bytes = new TextEncoder().encode("small");
        const response = await app.server.inject({
            method: "POST",
            url: "/api/blobs",
            headers: auth(owner.token),
            payload: {
                containerId: folderA,
                sha256: digestOf(bytes),
                size: config.MAX_UPLOAD_BYTES + 1,
                contentType: "text/plain"
            }
        });
        expect(response.statusCode).toBe(400);
    });

    it("answers 413 when the upload would take the account past its quota", async () => {
        // A service of its own rather than a second app: the quota is a config value, and this is the
        // one behaviour in the file that needs a different one.
        const service = new BlobService(
            db,
            app.server.blobStorage,
            acl,
            app.server.jobs,
            { ...config, USER_QUOTA_BYTES: 1 },
            app.server.log
        );
        const bytes = new TextEncoder().encode(`over quota ${prefix}`);

        await expect(
            service.requestUpload(owner.id, {
                containerId: folderA,
                sha256: digestOf(bytes),
                size: bytes.byteLength,
                contentType: "text/plain",
                role: "content",
                safety: "safe"
            })
        ).rejects.toMatchObject({ statusCode: 413 });
    });

    it("rejects bytes whose digest is not the one that was claimed, and leaves nothing behind", async () => {
        const claimed = new TextEncoder().encode(`honest bytes ${prefix}`);
        const substituted = new TextEncoder().encode(`forged bytes ${prefix}`);
        expect(substituted.byteLength).toBe(claimed.byteLength);

        const ticketResponse = await requestTicket(owner.token, folderA, claimed, "text/plain");
        const ticket = ticketResponse.json() as UploadTicket;
        // The ticket fixes the length and the type, not the content: sending different bytes of the
        // same size is exactly the substitution the digest check exists to catch.
        const before = new Set(await app.server.blobStorage.list(uploadPrefix));
        const stored = await putBytes(ticket, folderA, owner.token, substituted);
        expect(stored.statusCode).toBe(400);

        // Nothing verified, nothing under the digest's key, and the attempt's own object gone. The
        // pending row stays — another holder of the file may be uploading it — for the collector.
        expect((await blobRow(ticket.blob.id))?.status).toBe("pending");
        expect(await app.server.blobStorage.head(BlobStorage.key(ticket.blob.sha256))).toBeUndefined();
        const after = await app.server.blobStorage.list(uploadPrefix);
        expect(after.filter((key) => !before.has(key))).toEqual([]);
    });
});

/**
 * **An attempt writes only its own key** (security review 2026-12-14, M9).
 *
 * Every attempt for a digest used to stream to the one key the digest names, and a digest mismatch
 * deleted that key. A second ticket holder could hold a garbage PUT open, let somebody else's upload
 * be verified, then finish it: their bytes went over the verified object and the mismatch deleted it,
 * leaving a `ready` row over nothing.
 */
describe("an upload attempt", () => {
    it("cannot destroy a verified upload of the same file by finishing late with other bytes", async () => {
        const honest = new TextEncoder().encode(`honest file ${prefix} ${Date.now()}`);
        const garbage = Buffer.alloc(honest.byteLength, 0x78);

        // Both hold tickets for the digest before either sends a byte.
        const late = (await requestTicket(owner.token, folderB, honest, "text/plain")).json() as UploadTicket;
        const body = new PassThrough();
        body.write(garbage.subarray(0, garbage.length - 1));
        const slow = app.server.inject({
            method: "PUT",
            url: `${late.upload!.url}?containerId=${folderB}`,
            headers: { ...auth(owner.token), "content-type": "text/plain", "content-length": String(garbage.length) },
            payload: body
        });
        // Long enough for the slow PUT to be streaming into the store when the honest one starts.
        await new Promise((resolve) => setTimeout(resolve, 300));

        const verified = await upload(owner.token, folderA, honest, "text/plain");
        expect(verified.status).toBe("ready");

        body.end(garbage.subarray(garbage.length - 1));
        expect((await slow).statusCode).toBe(400);

        expect((await blobRow(verified.id))?.status).toBe("ready");
        const served = await app.server.inject({
            method: "GET",
            url: `/api/blobs/${verified.id}/content?containerId=${folderA}`,
            headers: auth(owner.token)
        });
        expect(served.statusCode).toBe(200);
        expect(served.body).toBe(new TextDecoder().decode(honest));
    });

    it("does not let a later ticket rewrite another account's pending file (L19)", async () => {
        const bytes = new TextEncoder().encode(`pending, somebody else's ${prefix} ${Date.now()}`);
        const ticket = (sha256: string, containerId: string, contentType: string, safety: string, token: string) =>
            app.server.inject({
                method: "POST",
                url: "/api/blobs",
                headers: auth(token),
                payload: { containerId, sha256, size: bytes.byteLength, contentType, safety, role: "content" }
            });
        const strangers = await newContainer("A stranger's folder");
        await acl.replaceGrants(strangers, owner.id, [{ subjectType: "user", subjectId: stranger.id, level: "edit" }]);

        // The owner's mirror flags the attachment; the sender, holding the same bytes, asks again.
        const first = await ticket(digestOf(bytes), folderA, "application/pdf", "unsafe", owner.token);
        expect(first.statusCode).toBe(201);
        const second = await ticket(digestOf(bytes), strangers, "text/html", "safe", stranger.token);
        expect(second.statusCode).toBe(201);
        const row = await blobRow((first.json() as UploadTicket).blob.id);
        expect(row).toMatchObject({ status: "pending", contentType: "application/pdf", safety: "unsafe" });

        // The one change a later ticket may make: flag the file, never clear it.
        const other = new TextEncoder().encode(`pending, flagged later ${prefix} ${Date.now()}`);
        const unflagged = await ticket(digestOf(other), folderA, "text/plain", "safe", owner.token);
        await ticket(digestOf(other), strangers, "text/plain", "unsafe", stranger.token);
        expect((await blobRow((unflagged.json() as UploadTicket).blob.id))?.safety).toBe("unsafe");
    });

    it("keeps the type a stored file was first stored with when the platform stores it again (L19)", async () => {
        const bytes = new TextEncoder().encode(`stored twice ${prefix} ${Date.now()}`);
        const service = app.server.blobService;
        const first = await service.store(bytes, "text/plain", {
            containerId: folderB,
            role: "content",
            uploadedBy: owner.id
        });
        await service.store(bytes, "text/html", { containerId: folderA, role: "content", uploadedBy: owner.id });
        expect((await blobRow(first.id))?.contentType).toBe("text/plain");
    });

    it("leaves its object to the collector only when a process died with it, and only after a day", async () => {
        const storage = app.server.blobStorage;
        // A key from a process that died two days ago, and one from an upload still arriving.
        const fresh = BlobStorage.uploadKey();
        const twoDaysAgo = (Date.now() - 48 * 60 * 60 * 1000).toString(16).padStart(12, "0");
        const stale = `${uploadPrefix}${twoDaysAgo.slice(0, 8)}-${twoDaysAgo.slice(8)}${fresh.slice(-23)}`;
        expect(uploadStartedAt(stale)).toBeLessThan(Date.now() - 47 * 60 * 60 * 1000);
        await storage.put(stale, new TextEncoder().encode("abandoned"), "text/plain");
        await storage.put(fresh, new TextEncoder().encode("arriving"), "text/plain");
        try {
            await app.server.blobService.collectOrphans();
            expect(await storage.head(stale)).toBeUndefined();
            expect(await storage.head(fresh)).toBeDefined();
        } finally {
            await storage.delete(stale).catch(() => undefined);
            await storage.delete(fresh).catch(() => undefined);
        }
    });
});

/**
 * **An id the client chose before it could ask** (ADR 0227).
 *
 * The desktop and Android apps keep a file the moment it is chosen and queue its upload, so the id is
 * already in a container's config when the ticket reaches the server. New bytes are stored under it;
 * bytes the instance already holds are reached through it as an alias, by every route.
 */
describe("a blob named by the client", () => {
    async function namedTicket(id: string, containerId: string, bytes: Uint8Array) {
        return app.server.inject({
            method: "POST",
            url: "/api/blobs",
            headers: auth(owner.token),
            payload: {
                id,
                containerId,
                sha256: digestOf(bytes),
                size: bytes.byteLength,
                contentType: "application/octet-stream"
            }
        });
    }

    it("stores new bytes under the id it was given", async () => {
        const bytes = randomBytes(64);
        const id = uuidv7();
        const ticketResponse = await namedTicket(id, folderA, bytes);
        expect(ticketResponse.statusCode).toBe(201);
        const ticket = ticketResponse.json() as UploadTicket;
        expect(ticket.blob.id).toBe(id);
        expect(ticket.upload.url).toBe(`/api/blobs/${id}/content`);

        const stored = await putBytes(ticket, folderA, owner.token, bytes);
        expect(stored.statusCode).toBe(200);
        expect((stored.json() as Blob).id).toBe(id);

        // Asked twice — a queue replaying a ticket whose answer it never saw — is the same ticket.
        const again = await namedTicket(id, folderA, bytes);
        expect(again.statusCode).toBe(201);
        expect((again.json() as UploadTicket).blob.id).toBe(id);
    });

    it("reaches bytes the instance already holds through the id, as an alias", async () => {
        const bytes = randomBytes(64);
        const first = await upload(owner.token, folderA, bytes, "application/octet-stream");

        const alias = uuidv7();
        const ticketResponse = await namedTicket(alias, folderB, bytes);
        expect(ticketResponse.statusCode).toBe(201);
        const ticket = ticketResponse.json() as UploadTicket;
        // The row is the one that holds the bytes; the PUT goes to the name the caller gave.
        expect(ticket.blob.id).toBe(first.id);
        expect(ticket.upload.url).toBe(`/api/blobs/${alias}/content`);
        const stored = await putBytes(ticket, folderB, owner.token, bytes);
        expect(stored.statusCode).toBe(200);
        expect((stored.json() as Blob).id).toBe(first.id);

        // Every door resolves it: the row, the bytes, and the safety flag.
        const row = await app.server.inject({
            method: "GET",
            url: `/api/blobs/${alias}?containerId=${folderB}`,
            headers: auth(owner.token)
        });
        expect(row.statusCode).toBe(200);
        expect((row.json() as Blob).sha256).toBe(digestOf(bytes));
        const content = await app.server.inject({
            method: "GET",
            url: `/api/blobs/${alias}/content?containerId=${folderB}`,
            headers: auth(owner.token)
        });
        expect(content.statusCode).toBe(200);
        expect(Buffer.compare(content.rawPayload, Buffer.from(bytes))).toBe(0);
        const flagged = await app.server.inject({
            method: "PATCH",
            url: `/api/blobs/${alias}?containerId=${folderB}`,
            headers: auth(owner.token),
            payload: { safety: "unsafe" }
        });
        expect(flagged.statusCode).toBe(200);
        expect((await blobRow(first.id))?.safety).toBe("unsafe");
    });

    it("grants nothing by itself: a container that never received the bytes still cannot read them", async () => {
        const bytes = randomBytes(64);
        await upload(owner.token, folderA, bytes, "application/octet-stream");
        const alias = uuidv7();
        expect((await namedTicket(alias, folderB, bytes)).statusCode).toBe(201);
        // No PUT: the ticket is a claim, and an alias of a claim is still a claim.
        const content = await app.server.inject({
            method: "GET",
            url: `/api/blobs/${alias}/content?containerId=${folderB}`,
            headers: auth(owner.token)
        });
        expect(content.statusCode).toBe(404);
    });

    it("refuses an id that already names other bytes", async () => {
        const first = await upload(owner.token, folderA, randomBytes(64), "application/octet-stream");
        const refused = await namedTicket(first.id, folderA, randomBytes(64));
        expect(refused.statusCode).toBe(409);
    });
});

/**
 * **What a picture is a picture of** (`BlobService.exportedFrom`), 2026-09-15.
 *
 * The chat's reader draws an attachment as the container it was exported from. A picture pasted into
 * a chat draft is a `file` under the draft, the draft is deleted once the message is sent, and the
 * guard lets an owner read their trash — so the trace led to a deleted file, and the message just sent
 * read "This is not shared with you". The same picture uploaded from RocketChat is the same blob, and
 * went the same way the moment the mirror stored it.
 */
describe("what a picture is a picture of", () => {
    async function sourceOf(blobId: string, containerId: string): Promise<string | null> {
        const response = await app.server.inject({
            method: "GET",
            url: `/api/blobs/${blobId}/source?containerId=${containerId}`,
            headers: auth(owner.token)
        });
        expect(response.statusCode).toBe(200);
        return (response.json() as { containerId: string | null }).containerId;
    }

    it("names the container it was exported from, and not once that container is in the trash", async () => {
        const bytes = tinyPdf(`Exported ${prefix}`);
        const attachment = await newContainer("A message's attachment");
        const source = await newContainer("A pasted picture");
        const blob = await upload(owner.token, attachment, bytes, "application/pdf");
        await db
            .insert(blobReferences)
            .values({ id: uuidv7(), blobId: blob.id, containerId: source, role: "export", verified: true });
        expect(await sourceOf(blob.id, attachment)).toBe(source);

        await db.update(containers).set({ deletedAt: new Date() }).where(eq(containers.id, source));
        expect(await sourceOf(blob.id, attachment)).toBeNull();
    });

    it("does not name a file as the export of the bytes it holds", async () => {
        const bytes = tinyPdf(`Itself ${prefix}`);
        const file = await newContainer("screenshot.png");
        const attachment = await newContainer("A message's attachment");
        await upload(owner.token, file, bytes, "application/pdf");
        const blob = await upload(owner.token, attachment, bytes, "application/pdf");
        // What exporting a file as its own type used to leave behind, beside its `content` reference.
        await db
            .insert(blobReferences)
            .values({ id: uuidv7(), blobId: blob.id, containerId: file, role: "export", verified: true });
        expect(await sourceOf(blob.id, attachment)).toBeNull();
    });
});

describe("a blob is reached through a container, never on its own", () => {
    it("refuses an upload into a container the caller may not edit", async () => {
        const bytes = new TextEncoder().encode(`not allowed ${prefix}`);

        const hidden = await requestTicket(stranger.token, folderA, bytes, "text/plain");
        expect(hidden.statusCode).toBe(404);

        // The viewer can see the container, so the honest answer is that viewing is not enough.
        const readOnly = await requestTicket(viewer.token, folderA, bytes, "text/plain");
        expect(readOnly.statusCode).toBe(403);
    });

    it("hides a blob from a caller who cannot reach the container that holds it", async () => {
        const blob = await upload(owner.token, folderA, tinyPdf(`Private ${prefix}`), "application/pdf");

        const stranged = await app.server.inject({
            method: "GET",
            url: `/api/blobs/${blob.id}?containerId=${folderA}`,
            headers: auth(stranger.token)
        });
        expect(stranged.statusCode).toBe(404);

        // A container the caller *can* read, but which does not reference this blob: still 404, so a
        // blob id cannot be probed for from anywhere its bytes do not live.
        const wrongContainer = await app.server.inject({
            method: "GET",
            url: `/api/blobs/${blob.id}?containerId=${folderB}`,
            headers: auth(owner.token)
        });
        expect(wrongContainer.statusCode).toBe(404);

        // The viewer's `view` grant on folderA is enough to read it there.
        const permitted = await app.server.inject({
            method: "GET",
            url: `/api/blobs/${blob.id}?containerId=${folderA}`,
            headers: auth(viewer.token)
        });
        expect(permitted.statusCode).toBe(200);
    });
});

describe("GET /api/blobs/:id/content", () => {
    it("streams the bytes through the platform, with the disposition it decided", async () => {
        const bytes = tinyPdf(`Downloadable ${prefix}`);
        const blob = await upload(owner.token, folderA, bytes, "application/pdf");

        const response = await app.server.inject({
            method: "GET",
            url: `/api/blobs/${blob.id}/content?containerId=${folderA}&download=true`,
            headers: auth(viewer.token)
        });
        expect(response.statusCode).toBe(200);
        expect(new Uint8Array(response.rawPayload)).toEqual(bytes);

        // Everything about the response is the platform's decision, not the store's: the filename
        // comes from the container the caller asked through, and nothing here names a bucket.
        expect(response.headers["content-type"]).toBe("application/pdf");
        const disposition = String(response.headers["content-disposition"]);
        expect(disposition).toContain("attachment");
        expect(decodeURIComponent(disposition)).toContain("Quarterly report.pdf");
        expect(response.headers["accept-ranges"]).toBe("bytes");
        expect(response.headers.location).toBeUndefined();
    });

    it("names the bytes by their digest, and does not send them to a caller who has them", async () => {
        const blob = await upload(owner.token, folderA, tinyPdf(`Unchanged ${prefix}`), "application/pdf");
        const url = `/api/blobs/${blob.id}/content?containerId=${folderA}`;

        const first = await app.server.inject({ method: "GET", url, headers: auth(viewer.token) });
        const etag = String(first.headers.etag);
        expect(etag).toMatch(/^W\/"[0-9a-f]{64}"$/);

        const again = await app.server.inject({
            method: "GET",
            url,
            headers: { ...auth(viewer.token), "if-none-match": etag }
        });
        expect(again.statusCode).toBe(304);
        expect(again.rawPayload.length).toBe(0);

        // A 304 is still a read: somebody who may not see the file is not told it is unchanged.
        const stranged = await app.server.inject({
            method: "GET",
            url,
            headers: { ...auth(stranger.token), "if-none-match": etag }
        });
        expect(stranged.statusCode).toBe(404);
    });

    /**
     * Fastify's own HEAD route ran the GET handler and drained the stream it sent, so a HEAD read the
     * whole object out of the store (security review 2026-12-14, L20).
     */
    it("answers HEAD from the row, without reading the object", async () => {
        const bytes = tinyPdf(`Headed ${prefix}`);
        const blob = await upload(owner.token, folderA, bytes, "application/pdf");
        const read = vi.spyOn(app.server.blobStorage, "read");
        try {
            const response = await app.server.inject({
                method: "HEAD",
                url: `/api/blobs/${blob.id}/content?containerId=${folderA}`,
                headers: auth(viewer.token)
            });
            expect(response.statusCode).toBe(200);
            expect(response.headers["content-length"]).toBe(String(bytes.byteLength));
            expect(response.headers["content-type"]).toBe("application/pdf");
            expect(response.headers.etag).toBe(`W/"${blob.sha256}"`);
            expect(response.rawPayload.length).toBe(0);
            expect(read).not.toHaveBeenCalled();

            // Still a read: refused to somebody who may not see the file.
            const stranged = await app.server.inject({
                method: "HEAD",
                url: `/api/blobs/${blob.id}/content?containerId=${folderA}`,
                headers: auth(stranger.token)
            });
            expect(stranged.statusCode).toBe(404);
        } finally {
            read.mockRestore();
        }
    });

    it("answers a range request with 206 and only those bytes", async () => {
        const bytes = tinyPdf(`Seekable ${prefix}`);
        const blob = await upload(owner.token, folderA, bytes, "application/pdf");

        const response = await app.server.inject({
            method: "GET",
            url: `/api/blobs/${blob.id}/content?containerId=${folderA}`,
            headers: { ...auth(owner.token), range: "bytes=0-9" }
        });
        expect(response.statusCode).toBe(206);
        expect(new Uint8Array(response.rawPayload)).toEqual(bytes.slice(0, 10));
        expect(response.headers["content-range"]).toBe(`bytes 0-9/${bytes.byteLength}`);
    });
});

describe("the safety override", () => {
    it("flips the flag for everyone holding the same bytes, and needs edit to do it", async () => {
        const blob = await upload(owner.token, folderA, tinyPdf(`Unsafe ${prefix}`), "application/pdf", "attachment");

        const refused = await app.server.inject({
            method: "PATCH",
            url: `/api/blobs/${blob.id}?containerId=${folderA}`,
            headers: auth(viewer.token),
            payload: { safety: "unsafe" }
        });
        expect(refused.statusCode).toBe(403);

        const told = vi.spyOn(app.server.notify, "blobSafetyChanged");
        const patched = await app.server.inject({
            method: "PATCH",
            url: `/api/blobs/${blob.id}?containerId=${folderA}`,
            headers: auth(owner.token),
            payload: { safety: "unsafe" }
        });
        expect(patched.statusCode).toBe(200);
        expect((patched.json() as Blob).safety).toBe("unsafe");
        // The owner's other windows say `blob.safetyChanged` too (2026-12-14); the refusal told nobody.
        expect(told.mock.calls).toEqual([[owner.id, blob.id, "unsafe"]]);
        told.mockRestore();
    });

    it("moves every container that lists the file, so each listing is sent again (ADR 0103)", async () => {
        /*
         * The flag is on the `Blob` DTO, so it is inside every listing that names the bytes — and a
         * listing is only pushed again for a container whose `rev` moved. Updating the blob row alone
         * left the desktop copy answering with the flag it was last sent, for ever.
         */
        const bytes = tinyPdf(`Two homes ${prefix}`);
        const blob = await upload(owner.token, folderA, bytes, "application/pdf", "attachment");
        await upload(owner.token, folderB, bytes, "application/pdf", "attachment");
        const rev = async (containerId: string) => {
            const [row] = await db.execute<{ rev: string }>(sql`select rev from container where id = ${containerId}`);
            return BigInt(row!.rev);
        };
        const before = { a: await rev(folderA), b: await rev(folderB) };

        const patched = await app.server.inject({
            method: "PATCH",
            url: `/api/blobs/${blob.id}?containerId=${folderA}`,
            headers: auth(owner.token),
            payload: { safety: "unsafe" }
        });
        expect(patched.statusCode).toBe(200);

        // Both homes, not only the one the request came through: the flag is about the bytes.
        expect(await rev(folderA)).toBeGreaterThan(before.a);
        expect(await rev(folderB)).toBeGreaterThan(before.b);
    });
});

describe("the orphan collector", () => {
    it("deletes what nothing references and spares what something does", async () => {
        const storage = app.server.blobStorage;
        const service = app.server.blobService;

        const orphan = await service.store(new TextEncoder().encode(`orphan ${prefix}`), "text/plain", {
            containerId: folderB,
            role: "gc",
            uploadedBy: owner.id
        });
        const kept = await service.store(new TextEncoder().encode(`kept ${prefix}`), "text/plain", {
            containerId: folderB,
            role: "gc",
            uploadedBy: owner.id
        });
        // Extraction of both has to be over before the clocks are moved, or it would move them back.
        await app.server.jobs.idle();

        await service.dereference(orphan.id, folderB, "gc");
        expect((await blobRow(orphan.id))?.refcount).toBe(0);

        // Inside the grace period nothing is collected, however unreferenced it is.
        await service.collectOrphans();
        expect(await blobRow(orphan.id)).toBeDefined();

        await backdate(orphan.id);
        await backdate(kept.id);
        expect(await service.collectOrphans()).toBeGreaterThanOrEqual(1);

        expect(await blobRow(orphan.id)).toBeUndefined();
        expect(await storage.head(BlobStorage.key(orphan.sha256))).toBeUndefined();

        expect(await blobRow(kept.id)).toBeDefined();
        expect(await storage.head(BlobStorage.key(kept.sha256))).toBeDefined();
        const references = await db.select().from(blobReferences).where(eq(blobReferences.blobId, kept.id));
        expect(references).toHaveLength(1);
    });
});

/**
 * Compaction (ADR 0005).
 *
 * The whole of the risk here is **silence**: a blob served without being decompressed is a corrupt
 * download rather than an error, and `size` drifting to mean the object rather than the file would be
 * a quota that charges the wrong number with nothing on screen to say so. So these read the bytes
 * back through the route a browser uses rather than asserting on the row and calling it proved.
 */
describe("compaction", () => {
    /** Prose, so it actually compresses; long enough to clear the sweep's floor. */
    const compressible = (marker: string) => new TextEncoder().encode(`${marker} `.repeat(4000));

    it("stores a compressible file smaller and serves it back byte for byte", async () => {
        const bytes = compressible(`compact-${prefix}`);
        const blob = await upload(owner.token, folderA, bytes, "text/plain");
        await app.server.jobs.idle();

        const before = await blobRow(blob.id);
        expect(before?.encoding).toBe("identity");

        expect(await app.server.blobService.compact()).toBeGreaterThanOrEqual(1);

        const after = await blobRow(blob.id);
        expect(after?.encoding).toBe("zstd");
        // `size` is the file and never moves — the quota, the storage page and the download all
        // speak about it. `stored_size` is the object, and is the one that got smaller.
        expect(after?.size).toBe(bytes.byteLength);
        expect(after!.storedSize!).toBeLessThan(bytes.byteLength / 2);
        expect(after?.storageKey).not.toBe(before?.storageKey);
        expect(after?.supersededKey).toBe(before?.storageKey);

        const served = await app.server.inject({
            method: "GET",
            url: `/api/blobs/${blob.id}/content?containerId=${folderA}`,
            headers: auth(owner.token)
        });
        expect(served.statusCode).toBe(200);
        expect(Buffer.from(served.rawPayload).equals(Buffer.from(bytes))).toBe(true);
        expect(served.headers["content-length"]).toBe(String(bytes.byteLength));
    });

    it("answers a byte range out of a compressed object", async () => {
        const bytes = compressible(`ranged-${prefix}`);
        const blob = await upload(owner.token, folderA, bytes, "text/plain");
        await app.server.jobs.idle();
        await app.server.blobService.compact();
        expect((await blobRow(blob.id))?.encoding).toBe("zstd");

        const served = await app.server.inject({
            method: "GET",
            url: `/api/blobs/${blob.id}/content?containerId=${folderA}`,
            headers: { ...auth(owner.token), range: "bytes=100-199" }
        });
        expect(served.statusCode).toBe(206);
        expect(served.headers["content-range"]).toBe(`bytes 100-199/${bytes.byteLength}`);
        expect(Buffer.from(served.rawPayload).equals(Buffer.from(bytes.subarray(100, 200)))).toBe(true);

        // A range this cannot interpret becomes the whole body rather than a guess at what was meant.
        const multi = await app.server.inject({
            method: "GET",
            url: `/api/blobs/${blob.id}/content?containerId=${folderA}`,
            headers: { ...auth(owner.token), range: "bytes=0-9,20-29" }
        });
        expect(multi.statusCode).toBe(200);
        expect(multi.rawPayload.byteLength).toBe(bytes.byteLength);
    });

    it("leaves an already-compressed type alone and does not look at it twice", async () => {
        // A PNG header on bytes that would compress beautifully. The policy does not read them.
        const bytes = new Uint8Array([
            ...[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
            ...compressible(`png-${prefix}`)
        ]);
        const blob = await upload(owner.token, folderA, bytes, "image/png");
        await app.server.jobs.idle();

        await app.server.blobService.compact();
        const after = await blobRow(blob.id);
        expect(after?.encoding).toBe("identity");
        expect(after?.storedSize).toBeNull();
        // Stamped anyway: "tried and it was not worth it" has to be distinguishable from "not tried",
        // or every sweep for the rest of this instance's life reads this object again to find out.
        expect(after?.compactedAt).not.toBeNull();
    });

    it("refuses a form that does not win by enough", async () => {
        // Random bytes under a type nothing denylists: the attempt is made, loses, and the file is
        // stored as it arrived rather than nine bytes larger.
        const bytes = randomBytes(64 * 1024);
        const blob = await upload(owner.token, folderA, bytes, "application/octet-stream");
        await app.server.jobs.idle();

        await app.server.blobService.compact();
        const after = await blobRow(blob.id);
        expect(after?.encoding).toBe("identity");
        expect(after?.compactedAt).not.toBeNull();

        const served = await app.server.inject({
            method: "GET",
            url: `/api/blobs/${blob.id}/content?containerId=${folderA}`,
            headers: auth(owner.token)
        });
        expect(Buffer.from(served.rawPayload).equals(bytes)).toBe(true);
    });

    it("still deduplicates a re-upload of a file it has since compacted", async () => {
        // The path that would break first and most quietly: `matchesStoredObject` compares the
        // incoming bytes against the stored object, and a compacted object is not the file.
        const bytes = compressible(`dedup-${prefix}`);
        const first = await upload(owner.token, folderA, bytes, "text/plain");
        await app.server.jobs.idle();
        await app.server.blobService.compact();
        expect((await blobRow(first.id))?.encoding).toBe("zstd");

        const second = await upload(owner.token, folderB, bytes, "text/plain");
        expect(second.id).toBe(first.id);
        const references = await db.select().from(blobReferences).where(eq(blobReferences.blobId, first.id));
        expect(references.map((row) => row.containerId).sort()).toEqual([folderA, folderB].sort());
    });

    it("extracts text out of a compacted PDF", async () => {
        // Extraction reads the object too, and a PDF handed to pdfjs as a zstd frame parses as
        // nothing at all — a file that quietly stops being findable rather than an error.
        const bytes = tinyPdf(`Compacted ${prefix}`);
        const blob = await upload(owner.token, folderA, bytes, "application/pdf");
        await app.server.jobs.idle();
        await app.server.blobService.compact();

        // Extraction already ran, over the uncompressed object. Ask for it again over the new one.
        await db.update(blobs).set({ extractionStatus: "pending", extractedText: null }).where(eq(blobs.id, blob.id));
        await app.server.jobs.enqueue("extract", { blobId: blob.id }, { key: blob.id });
        await app.server.jobs.idle();

        expect(await app.server.blobService.text(blob.id)).toContain(`Compacted ${prefix}`);
    });

    it("hands a copy that keeps compressed bytes the stored frame, and everybody else the file", async () => {
        const bytes = compressible(`stored-${prefix}`);
        const blob = await upload(owner.token, folderA, bytes, "text/plain");
        await app.server.jobs.idle();
        await app.server.blobService.compact();

        const read = async (stored: boolean) => {
            const opened = await app.server.blobService.openContent(owner.id, blob.id, folderA, {
                download: false,
                stored
            });
            if (opened.status === 304) {
                throw new Error("unexpected 304");
            }
            const chunks: Buffer[] = [];
            for await (const chunk of opened.body) {
                chunks.push(Buffer.from(chunk as Uint8Array));
            }
            return { opened, body: Buffer.concat(chunks) };
        };

        const kept = await read(true);
        expect(kept.opened.encoding).toBe("zstd");
        expect(kept.opened.fileLength).toBe(bytes.length);
        expect(kept.body.length).toBeLessThan(bytes.length);
        expect(decode(kept.body, "zstd").equals(Buffer.from(bytes))).toBe(true);

        const plain = await read(false);
        expect(plain.opened.encoding).toBeUndefined();
        expect(plain.body.equals(Buffer.from(bytes))).toBe(true);
    });

    it("tells a copy a swept file is not worth compressing, so it does not try either", async () => {
        const bytes = randomBytes(8192);
        const blob = await upload(owner.token, folderA, bytes, "application/octet-stream");
        await app.server.jobs.idle();
        await app.server.blobService.compact();

        const opened = await app.server.blobService.openContent(owner.id, blob.id, folderA, {
            download: false,
            stored: true
        });
        expect(opened.status).toBe(200);
        expect(opened.status === 200 && opened.encoding).toBe("identity");
    });

    it("keeps the object it replaced until the grace period is up, then collects it", async () => {
        const bytes = compressible(`debris-${prefix}`);
        const blob = await upload(owner.token, folderB, bytes, "text/plain");
        await app.server.jobs.idle();
        await app.server.blobService.compact();

        const row = await blobRow(blob.id);
        expect(row?.supersededKey).toBe(BlobStorage.key(blob.sha256));
        // Still there, on purpose: a request that read the row a moment before the repoint is still
        // holding the old key.
        expect(await app.server.blobStorage.head(row!.supersededKey!)).toBeDefined();

        await app.server.blobService.collectOrphans();
        expect(await app.server.blobStorage.head(row!.supersededKey!)).toBeDefined();

        await backdate(blob.id);
        await app.server.blobService.collectOrphans();
        expect(await app.server.blobStorage.head(BlobStorage.key(blob.sha256))).toBeUndefined();
        expect((await blobRow(blob.id))?.supersededKey).toBeNull();

        // And the file is still readable, which is the whole point of doing it in two steps.
        const served = await app.server.inject({
            method: "GET",
            url: `/api/blobs/${blob.id}/content?containerId=${folderB}`,
            headers: auth(owner.token)
        });
        expect(Buffer.from(served.rawPayload).equals(Buffer.from(bytes))).toBe(true);
    });

    it("keeps the object the compactor that won made live, when a second one loses the race", async () => {
        /*
         * Two compactors on one blob (security review 2026-09-17, M5). The key is derived from the
         * row, so both write the same object; the second's conditional repoint fails, and it used to
         * delete that object — which by then was the one the winner's row named. The row then pointed
         * at nothing and the collector took the original a day later.
         *
         * Run as two calls with the *same* row rather than two concurrent sweeps, which is the same
         * interleaving without the race: the loser is by definition working from the row as it was
         * before the winner repointed it. `compactOne` is private because a sweep is the only caller
         * in the product; this is the one place the two halves of the race can be told apart.
         */
        const bytes = compressible(`race-${prefix}`);
        const blob = await upload(owner.token, folderA, bytes, "text/plain");
        await app.server.jobs.idle();
        const before = (await blobRow(blob.id))!;
        const service = app.server.blobService as unknown as {
            compactOne(row: typeof before): Promise<number | undefined>;
        };

        expect(await service.compactOne(before)).toBeGreaterThan(0);
        const won = (await blobRow(blob.id))!;
        expect(won.encoding).toBe("zstd");
        // The loser, carrying the row it read before the winner committed.
        expect(await service.compactOne(before)).toBeUndefined();

        expect(await app.server.blobStorage.head(won.storageKey), "the live object survived").toBeDefined();
        const served = await app.server.inject({
            method: "GET",
            url: `/api/blobs/${blob.id}/content?containerId=${folderA}`,
            headers: auth(owner.token)
        });
        expect(served.statusCode).toBe(200);
        expect(Buffer.from(served.rawPayload).equals(Buffer.from(bytes))).toBe(true);
    });

    it("leaves a file above the compaction ceiling unread, and stamps it", async () => {
        // The ceiling is 64 MiB, which is not a file worth uploading in a test — so the row is made to
        // claim one. Everything the sweep decides before it reads the object is decided from the row.
        const bytes = compressible(`huge-${prefix}`);
        const blob = await upload(owner.token, folderA, bytes, "text/plain");
        await app.server.jobs.idle();
        await db
            .update(blobs)
            .set({ size: 65 * 1024 * 1024, compactedAt: null })
            .where(eq(blobs.id, blob.id));

        await app.server.blobService.compact();

        const after = await blobRow(blob.id);
        expect(after?.encoding).toBe("identity");
        // Stamped, so the next sweep does not consider it again for the rest of the instance's life.
        expect(after?.compactedAt).not.toBeNull();
        await db.update(blobs).set({ size: bytes.byteLength }).where(eq(blobs.id, blob.id));
    });

    it("stores a re-upload of a compacted file as the file, when both its objects are gone", async () => {
        /*
         * What M5 leaves behind, and what L6 is about: a compacted row whose object is missing. The
         * bytes used to be written to the `.zst` key with `encoding` left at `zstd`, so every read of
         * the file came out of the decompressor as an error and every later upload was a 409.
         */
        const bytes = compressible(`relost-${prefix}`);
        const first = await upload(owner.token, folderA, bytes, "text/plain");
        await app.server.jobs.idle();
        await app.server.blobService.compact();
        const compacted = (await blobRow(first.id))!;
        expect(compacted.encoding).toBe("zstd");
        await app.server.blobStorage.delete(compacted.storageKey);
        await app.server.blobStorage.delete(compacted.supersededKey!);

        const ticketResponse = await requestTicket(owner.token, folderB, bytes, "text/plain");
        const ticket = ticketResponse.json() as UploadTicket;
        expect(ticket.upload).not.toBeNull();
        expect((await putBytes(ticket, folderB, owner.token, bytes)).statusCode).toBe(200);

        const after = (await blobRow(first.id))!;
        expect(after.storageKey).toBe(BlobStorage.key(first.sha256));
        expect(after.encoding).toBe("identity");
        expect(after.storedSize).toBeNull();
        // The key it now names is not debris, and the collector must not be told to take it.
        expect(after.supersededKey).toBeNull();

        const served = await app.server.inject({
            method: "GET",
            url: `/api/blobs/${first.id}/content?containerId=${folderB}`,
            headers: auth(owner.token)
        });
        expect(served.statusCode).toBe(200);
        expect(Buffer.from(served.rawPayload).equals(Buffer.from(bytes))).toBe(true);
    });

    it("points a compacted row back at the original when only the compressed object is gone", async () => {
        // The cheaper half of the same repair: within the grace period the file compaction replaced is
        // still in the bucket, so the upload is deduplicated against it rather than written again.
        const bytes = compressible(`repoint-${prefix}`);
        const first = await upload(owner.token, folderA, bytes, "text/plain");
        await app.server.jobs.idle();
        await app.server.blobService.compact();
        const compacted = (await blobRow(first.id))!;
        await app.server.blobStorage.delete(compacted.storageKey);

        const second = await upload(owner.token, folderB, bytes, "text/plain");
        expect(second.id).toBe(first.id);

        const after = (await blobRow(first.id))!;
        expect(after.storageKey).toBe(compacted.supersededKey);
        expect(after.encoding).toBe("identity");
        expect(after.supersededKey).toBeNull();
    });

    it("compresses what the platform itself writes, at the moment it writes it", async () => {
        // `store` is holding the whole file already, so it does not wait for a sweep: there is no
        // length to discover and nothing to buffer.
        const bytes = compressible(`rendered-${prefix}`);
        const blob = await app.server.blobService.store(bytes, "text/plain", {
            containerId: folderB,
            role: "render",
            uploadedBy: owner.id
        });
        const row = await blobRow(blob.id);
        expect(row?.encoding).toBe("zstd");
        expect(row?.compactedAt).not.toBeNull();
        expect(blob.size).toBe(bytes.byteLength);
    });
});

/**
 * The switch that makes the release introducing compaction safe to roll out (ADR 0005).
 *
 * A server from before this existed serves `storage_key` and has never heard of `encoding`, so a
 * compacted row reaches it as a zstd frame it will answer as though it were the file — a corrupt
 * download with a 200 on it. During a rollout both versions are up, and a new pod that never passes
 * its readiness probe leaves the old one serving every request while the new one sweeps. So an
 * instance with the flag off must write **no** compressed object by any path, which is what this
 * asserts rather than trusting the two call sites to have remembered.
 */
describe("an instance that has not been told to compact", () => {
    let plain: App;
    let plainDb: Database;
    let plainClose: () => Promise<void>;

    beforeAll(async () => {
        const owned = createDatabase(config);
        plainDb = owned.db;
        plainClose = owned.close;
        plain = await buildApp({ ...config, BLOB_COMPACTION_ENABLED: false }, { db: plainDb });
    });

    afterAll(async () => {
        await plain?.close();
        await plainClose?.();
    });

    it("writes nothing compressed, by the sweep or by the platform's own writes", async () => {
        const bytes = new TextEncoder().encode(`unflagged ${prefix} `.repeat(4000));

        // The path that compresses inline when the flag is on.
        const stored = await plain.server.blobService.store(bytes, "text/plain", {
            containerId: folderB,
            role: "unflagged",
            uploadedBy: owner.id
        });
        const row = await blobRow(stored.id);
        expect(row?.encoding).toBe("identity");
        expect(row?.storedSize).toBe(bytes.byteLength);

        // And the sweep does nothing at all, however it is reached.
        expect(await plain.server.blobService.compact()).toBe(0);
        expect((await blobRow(stored.id))?.encoding).toBe("identity");

        await plain.server.blobService.dereference(stored.id, folderB, "unflagged");
    });
});

/**
 * The way back (ADR 0005, `docs/runbooks/enable-blob-compression.md`).
 *
 * `uncompact` is what an operator runs before returning to a release that cannot read `encoding`, so
 * "it restored the rows" is not the property that matters — "every object is once again exactly the
 * bytes that were uploaded, under the key those bytes hash to" is, because that is what the older
 * code will go looking for. Both restore paths are exercised: the cheap one, where the object
 * compaction replaced is still in the bucket, and the one after the collector has taken it.
 */
describe("undoing compaction", () => {
    const compressible = (marker: string) => new TextEncoder().encode(`${marker} `.repeat(4000));

    it("puts the file back under the key its digest names, by repoint or by rewrite", async () => {
        const cheap = compressible(`undo-cheap-${prefix}`);
        const rewritten = compressible(`undo-rewrite-${prefix}`);
        const first = await upload(owner.token, folderA, cheap, "text/plain");
        const second = await upload(owner.token, folderB, rewritten, "text/plain");
        await app.server.jobs.idle();
        await app.server.blobService.compact();
        expect((await blobRow(first.id))?.encoding).toBe("zstd");
        expect((await blobRow(second.id))?.encoding).toBe("zstd");

        // The second loses its original, the way a blob compacted more than a grace period ago has:
        // its restore has to decompress the file and write it back rather than repoint at it.
        const orphaned = (await blobRow(second.id))!.supersededKey!;
        await app.server.blobStorage.delete(orphaned);
        await db.update(blobs).set({ supersededKey: null }).where(eq(blobs.id, second.id));

        // At least these two: `uncompact` is instance-wide, like the sweep it reverses, so it also
        // takes whatever the tests above left compacted. The suite's own blobs are the only ones it
        // can reach — see the stamping in `beforeAll`.
        expect(await app.server.blobService.uncompact()).toBeGreaterThanOrEqual(2);

        for (const [blob, bytes] of [
            [first, cheap],
            [second, rewritten]
        ] as const) {
            const row = await blobRow(blob.id);
            expect(row?.encoding).toBe("identity");
            expect(row?.storedSize).toBeNull();
            // The canonical key, which is what a server that has never heard of `encoding` looks for.
            expect(row?.storageKey).toBe(BlobStorage.key(blob.sha256));

            // And the object under it is the file — hashed, not merely the right length.
            const stored = await app.server.blobStorage.read(row!.storageKey);
            const chunks: Buffer[] = [];
            for await (const chunk of stored.body) {
                chunks.push(Buffer.from(chunk as Uint8Array));
            }
            const plain = Buffer.concat(chunks);
            expect(createHash("sha256").update(plain).digest("hex")).toBe(blob.sha256);
            expect(plain.byteLength).toBe(bytes.byteLength);
        }
    });

    it("leaves the compressed object for the collector rather than deleting it", async () => {
        // The same two-step compaction used on the way in, for the same reason: a reader that read
        // the row a moment ago is holding the key this has just stopped using.
        const bytes = compressible(`undo-debris-${prefix}`);
        const blob = await upload(owner.token, folderA, bytes, "text/plain");
        await app.server.jobs.idle();
        await app.server.blobService.compact();
        const compacted = (await blobRow(blob.id))!.storageKey;

        await app.server.blobService.uncompact();
        const row = await blobRow(blob.id);
        expect(row?.supersededKey).toBe(compacted);
        expect(await app.server.blobStorage.head(compacted)).toBeDefined();

        await backdate(blob.id);
        await app.server.blobService.collectOrphans();
        expect(await app.server.blobStorage.head(compacted)).toBeUndefined();
        expect((await blobRow(blob.id))?.supersededKey).toBeNull();
    });

    it("does not re-compact what it has just restored", async () => {
        // `compacted_at` is left stamped on the way back. Without that, the next sweep would undo the
        // undo — and on an instance being rolled back that is the sweep racing the rollback.
        const bytes = compressible(`undo-stays-${prefix}`);
        const blob = await upload(owner.token, folderB, bytes, "text/plain");
        await app.server.jobs.idle();
        await app.server.blobService.compact();
        await app.server.blobService.uncompact();

        await app.server.blobService.compact();
        expect((await blobRow(blob.id))?.encoding).toBe("identity");
    });
});
