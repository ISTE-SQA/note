import type { Blob, UploadTicket } from "@note/protocol";
import { inArray, sql } from "drizzle-orm";
import { createHash, randomBytes } from "node:crypto";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import { loadConfig, type Config } from "../src/config.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { blobs, containers, identities, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";

/*
 * Which content-type parser a request meets, through the whole application and over a real socket.
 *
 * `acceptEmptyBodies` (`http/server.ts`) puts a catch-all `*` parser at the root, so a bodiless write
 * is routed rather than refused 415 and a body nobody can read still is. Two other places hold
 * parsers of their own, and both depend on Fastify resolving parsers per encapsulated scope:
 *
 * - `registerRawBodyScope` (`http/raw-body.ts`) — the blob upload and the release artefact — which
 *   removes every parser and hands the request stream over untouched;
 * - the render service's callbacks (`exports/routes.ts`), which add an `application/octet-stream`
 *   buffer parser on top of the inherited ones.
 *
 * If the root catch-all ever won inside either, an upload would be a 415, or arrive drained, and a
 * rendered export would never complete. `empty-body.test.ts` pins the parser on a bare Fastify; this
 * suite pins that the application around it still sends every body to the parser meant for it.
 *
 * Every body here is sent **chunked**, with no `content-length`: that is how a streaming gateway, and
 * the desktop app's origin proxy, forward a request, and it is the framing that made `acceptEmptyBodies`
 * necessary in the first place. `inject` sends a length, and cannot see a connection reset at all, so
 * the requests that matter go over a listener.
 */
const prefix = `parsers-${Date.now()}`;
const password = "test-password-not-secret";
const renderServiceToken = "test-render-service-token";

let config: Config;
let app: App;
let db: Database;
let close: () => Promise<void>;
let port = 0;

const owner = { id: uuidv7(), email: `${prefix}-owner@example.test`, token: "" };
let rootId = "";
let sortKey = 0;
/** Every blob this suite caused to exist: its object and its row are removed in `afterAll`. */
const createdBlobIds: string[] = [];

interface Answer {
    status: number;
    headers: IncomingHttpHeaders;
    body: Buffer;
}

/**
 * One request over the socket, its body framed `Transfer-Encoding: chunked` and never given a length.
 * No chunks is a bodiless request, framed the same way: the terminating chunk and nothing before it.
 * A connection reset rejects, so a test expecting a status fails on it rather than passing.
 */
function chunked(
    method: string,
    path: string,
    headers: Record<string, string>,
    chunks: Uint8Array[] = []
): Promise<Answer> {
    return new Promise((resolve, reject) => {
        const outgoing = httpRequest(
            {
                host: "127.0.0.1",
                port,
                method,
                path,
                headers: { ...headers, "transfer-encoding": "chunked" }
            },
            (incoming) => {
                const parts: Buffer[] = [];
                incoming.on("data", (part: Buffer) => parts.push(part));
                incoming.on("end", () =>
                    resolve({ status: incoming.statusCode ?? 0, headers: incoming.headers, body: Buffer.concat(parts) })
                );
                incoming.on("error", reject);
            }
        );
        outgoing.on("error", reject);
        for (const chunk of chunks) {
            outgoing.write(chunk);
        }
        outgoing.end();
    });
}

/** Splits `bytes` into a few uneven pieces, so a parser that kept only the first would be caught. */
function pieces(bytes: Uint8Array): Uint8Array[] {
    const cuts = [0, 1, Math.floor(bytes.byteLength / 3), Math.floor(bytes.byteLength / 2), bytes.byteLength];
    return cuts.slice(1).map((end, index) => bytes.subarray(cuts[index], end));
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });
const digestOf = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

async function newContainer(type: string, pluginId: string, title: string): Promise<string> {
    const id = uuidv7();
    sortKey += 1;
    await db.insert(containers).values({
        id,
        type,
        pluginId,
        parentId: rootId,
        rootId,
        sortKey: `a${sortKey}`,
        title,
        ownerId: owner.id
    });
    return id;
}

/** What the platform serves for a blob, read back through its own download route. */
async function download(blobId: string, containerId: string): Promise<Buffer> {
    const response = await app.server.inject({
        method: "GET",
        url: `/api/blobs/${blobId}/content?containerId=${containerId}`,
        headers: auth(owner.token)
    });
    expect(response.statusCode).toBe(200);
    return response.rawPayload;
}

beforeAll(async () => {
    config = loadConfig({
        ...process.env,
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        AUTH_SECRET: "test-secret-that-is-long-enough-for-the-checks",
        DATABASE_URL: process.env.DATABASE_URL ?? "postgres://note:note@127.0.0.1:5432/note",
        // Nothing listens here, so `BullJobs.connect` falls back to in-process jobs, and no job of
        // this suite's can be left in the dev instance's Redis for a real worker to pick up.
        REDIS_URL: "redis://127.0.0.1:6399",
        PUBLIC_ORIGIN: "http://localhost:4242",
        RENDER_SERVICE_TOKEN: renderServiceToken,
        S3_ACCESS_KEY_ID: process.env.S3_ACCESS_KEY_ID ?? "noteaccess",
        S3_SECRET_ACCESS_KEY: process.env.S3_SECRET_ACCESS_KEY ?? "notesecret"
    } as NodeJS.ProcessEnv);

    const owned = createDatabase(config);
    db = owned.db;
    close = owned.close;
    app = await buildApp(config, { db });

    await db.insert(users).values({
        id: owner.id,
        email: owner.email,
        displayName: owner.email,
        role: "member",
        passwordHash: await hashPassword(password)
    });
    await db.insert(identities).values({ id: uuidv7(), userId: owner.id, provider: "local", subject: owner.id });
    rootId = (await app.server.containerService.ensureUserRoot(owner.id)).id;

    await app.server.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.server.address();
    port = typeof address === "object" && address ? address.port : 0;

    // Signed in over the socket, with the credentials sent chunked: the root's JSON parser, not its
    // catch-all, has to be the one that reads them.
    const login = await chunked("POST", "/api/auth/login", { "content-type": "application/json" }, [
        Buffer.from(JSON.stringify({ email: owner.email, password }))
    ]);
    expect(login.status).toBe(200);
    owner.token = (JSON.parse(login.body.toString("utf8")) as { accessToken: string }).accessToken;
});

afterAll(async () => {
    if (db) {
        await app?.server.jobs.idle();
        const mine =
            createdBlobIds.length > 0
                ? await db
                      .select({ id: blobs.id, storageKey: blobs.storageKey })
                      .from(blobs)
                      .where(inArray(blobs.id, createdBlobIds))
                : [];
        for (const row of mine) {
            await app?.server.blobStorage.delete(row.storageKey).catch(() => undefined);
        }
        // blob_reference and export_job cascade from the container; the blob rows themselves do not.
        await db.execute(sql`delete from container where owner_id = ${owner.id}`);
        if (mine.length > 0) {
            await db.delete(blobs).where(
                inArray(
                    blobs.id,
                    mine.map((row) => row.id)
                )
            );
        }
        await db.execute(sql`delete from session where user_id = ${owner.id}`);
        await db.execute(sql`delete from identity where user_id = ${owner.id}`);
        await db.execute(sql`delete from "user" where id = ${owner.id}`);
    }
    await app?.close();
    await close?.();
});

describe("an upload, in the raw-body scope", () => {
    /*
     * Three types, each of which a parser outside the scope would get wrong in its own way: the
     * root's catch-all refuses an `image/png` that carries bytes, Fastify's text parser drains a
     * `text/plain` (which happened once — `raw-body.ts` says so), and its JSON parser refuses a
     * `.json` file that is not valid JSON, or replaces one that is with an object.
     */
    const files: [string, () => Uint8Array][] = [
        ["image/png", () => new Uint8Array(randomBytes(48 * 1024))],
        ["text/plain", () => new TextEncoder().encode(`${prefix} plain text\n`.repeat(400))],
        ["application/json", () => new TextEncoder().encode(`{"cut off by ${prefix}": [1, 2, `)]
    ];

    it.each(files)("arrives as the exact bytes of a %s file", async (contentType, make) => {
        const bytes = make();
        const containerId = await newContainer("directory", "note.core", `Upload ${contentType}`);
        const ticketResponse = await app.server.inject({
            method: "POST",
            url: "/api/blobs",
            headers: auth(owner.token),
            payload: { containerId, sha256: digestOf(bytes), size: bytes.byteLength, contentType, role: "content" }
        });
        expect(ticketResponse.statusCode).toBe(201);
        const ticket = ticketResponse.json() as UploadTicket;
        createdBlobIds.push(ticket.blob.id);
        expect(ticket.upload).not.toBeNull();

        const stored = await chunked(
            "PUT",
            `${ticket.upload!.url}?containerId=${containerId}`,
            { ...auth(owner.token), ...ticket.upload!.headers },
            pieces(bytes)
        );
        expect(stored.status).toBe(200);
        const blob = JSON.parse(stored.body.toString("utf8")) as Blob;
        // Counted and hashed by the platform as the bytes went past: a drained or re-encoded body
        // fails here, as a digest mismatch, before anything is read back.
        expect(blob.status).toBe("ready");
        expect(blob.size).toBe(bytes.byteLength);
        expect(blob.sha256).toBe(digestOf(bytes));

        const served = await download(blob.id, containerId);
        expect(served.byteLength).toBe(bytes.byteLength);
        expect(served.equals(Buffer.from(bytes))).toBe(true);
    });

    it("hands the release artefact route its body unread, too", async () => {
        // The other `registerRawBodyScope`. Publishing a release would offer it to every desktop app
        // on the dev instance, so this one is not completed: the route's guard is a preHandler, which
        // runs *after* the body is parsed, so an anonymous caller is told 401 only if the scope's own
        // parser took the bytes. The root's catch-all would have answered 415 before the guard ran.
        const refused = await chunked(
            "PUT",
            "/api/desktop/releases/artifact?ticket=not-a-ticket",
            { "content-type": "application/octet-stream" },
            [randomBytes(4096)]
        );
        expect(refused.status).toBe(401);
    });
});

describe("a rendered export, in the render callbacks' scope", () => {
    const asRenderService = { authorization: `Bearer ${renderServiceToken}` };

    async function collectedJob(title: string, mimeType: string): Promise<{ jobId: string; containerId: string }> {
        const containerId = await newContainer("document", "dev.note.document", title);
        const requested = await app.server.inject({
            method: "POST",
            url: `/api/containers/${containerId}/export`,
            headers: auth(owner.token),
            payload: { mimeType }
        });
        expect(requested.statusCode).toBe(202);
        const jobId = (requested.json() as { id: string }).id;
        const collected = await app.server.inject({
            method: "GET",
            url: `/api/internal/render/jobs/${jobId}`,
            headers: asRenderService
        });
        expect(collected.statusCode).toBe(200);
        return { jobId, containerId };
    }

    it("reads the rendered file through its own octet-stream parser, byte for byte", async () => {
        const { jobId, containerId } = await collectedJob("Rendered", "application/pdf");
        const bytes = Buffer.concat([Buffer.from(`%PDF-1.7\n% ${prefix}\n`), randomBytes(32 * 1024)]);

        const result = await chunked(
            "POST",
            `/api/internal/render/jobs/${jobId}/result`,
            { ...asRenderService, "content-type": "application/octet-stream" },
            pieces(bytes)
        );
        expect(result.status).toBe(200);
        const completed = JSON.parse(result.body.toString("utf8")) as { status: string; blobId: string | null };
        expect(completed.status).toBe("done");
        expect(completed.blobId).not.toBeNull();
        createdBlobIds.push(completed.blobId!);

        const served = await download(completed.blobId!, containerId);
        expect(served.byteLength).toBe(bytes.byteLength);
        expect(served.equals(bytes)).toBe(true);
    });

    it("still reads a JSON failure report with the parser it inherited", async () => {
        const { jobId } = await collectedJob("Failed", "image/svg+xml");
        const reported = await chunked(
            "POST",
            `/api/internal/render/jobs/${jobId}/failure`,
            { ...asRenderService, "content-type": "application/json" },
            [Buffer.from(JSON.stringify({ error: `no SVG for ${prefix}` }))]
        );
        expect(reported.status).toBe(200);
        const failed = JSON.parse(reported.body.toString("utf8")) as { status: string; error: string };
        expect(failed.status).toBe("failed");
        expect(failed.error).toBe(`no SVG for ${prefix}`);
    });
});

describe("the root scope, through the whole application", () => {
    /*
     * `empty-body.test.ts` pins these against a bare Fastify. Here they go through `buildApp` — the
     * error handler, the transport, the rate limiter — and, which that file's first case does not,
     * with the chunked framing: a request with no content type and no length is one Fastify never
     * hands to a parser at all, so it would pass with no `acceptEmptyBodies` in the tree.
     */
    it("routes a bodiless POST with no content type, as a streaming gateway forwards it", async () => {
        // The case that started it: the session refresh, which has no cookie here and so answers 401
        // from inside the handler. A 415 means the request never reached it.
        const refreshed = await chunked("POST", "/api/auth/refresh", {});
        expect(refreshed.status).toBe(401);
    });

    it("routes a bodiless DELETE with no content type", async () => {
        const revoked = await chunked("DELETE", `/api/tokens/${uuidv7()}`, auth(owner.token));
        expect(revoked.status).not.toBe(415);
        expect([204, 404]).toContain(revoked.status);
    });

    it("answers a JSON route sent a type nobody reads with 415, and does not reset the connection", async () => {
        const refused = await chunked("POST", "/api/auth/login", { "content-type": "application/xml" }, [
            Buffer.from(`<login email="${owner.email}"/>`)
        ]);
        expect(refused.status).toBe(415);
        expect(JSON.parse(refused.body.toString("utf8"))).toMatchObject({ error: { message: expect.any(String) } });
    });
});
