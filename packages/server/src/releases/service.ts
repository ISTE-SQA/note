import {
    releaseChannelFile,
    releaseUploadRequestSchema,
    type DesktopRelease,
    type ReleasePlatform,
    type ReleaseUploadRequest,
    type ReleaseUploadTicket
} from "@note/protocol";
import { and, desc, eq, ne } from "drizzle-orm";
import { SignJWT, jwtVerify } from "jose";
import { createHash, randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import { PassThrough } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { BlobStorage } from "../blobs/storage.js";
import type { Config } from "../config.js";
import { desktopReleases, users } from "../db/schema.js";
import type { Database } from "../db/index.js";
import { badRequest, notFound } from "../http/errors.js";
import type { Logger } from "../logger.js";

/**
 * The desktop installers this instance serves (ADR 0101).
 *
 * **Addressed by name, not by content.** Every other object in this system is content-addressed
 * (`BlobStorage.key`), which is right when the same bytes can arrive from two people and wrong here:
 * electron-updater reads a `latest.yml` that names a file, then asks for that file by that name. A
 * content-addressed store would need a second table mapping one to the other, which is the table
 * below doing the same job twice. So releases live under their own prefix, keyed by what they are.
 *
 * The digest is still computed and stored — not to address the object, but because it is what
 * electron-updater checks the download against, and because a mismatch between the artefact and the
 * channel file is exactly the failure that would otherwise be discovered by a user mid-upgrade.
 */

/** Where a release's bytes live. Pure, so the key can be recomputed from the row at any time. */
export function releaseKey(version: string, platform: ReleasePlatform, fileName: string): string {
    return `releases/${version}/${platform}/${fileName}`;
}

export interface PublishInput extends ReleaseUploadRequest {
    body: Readable;
    publishedBy: string;
}

/** The ticket's own audience, so it can only ever be presented where a ticket is expected. */
const ticketAudience = "note-release-upload";
/** Long enough to send a few hundred megabytes on a bad connection, short enough to be a ticket. */
const ticketTtlSeconds = 3600;

/** Desktop releases: upload tickets, publishing an artefact with its channel file, and serving the latest. */
export class ReleaseService {
    constructor(
        private readonly db: Database,
        private readonly storage: BlobStorage,
        private readonly config: Config,
        private readonly log: Logger
    ) {}

    /**
     * Signs a description of the upload that is about to happen.
     *
     * Nothing is written here. The alternative — a row in `pending` state — means an upload that dies
     * half way leaves a release in the list that cannot be downloaded, and a sweeper to clean it up.
     * A signed ticket has neither problem: it either comes back with the bytes or it expires.
     */
    async issueTicket(userId: string, request: ReleaseUploadRequest): Promise<ReleaseUploadTicket> {
        const expiresAt = new Date(Date.now() + ticketTtlSeconds * 1000);
        const ticket = await new SignJWT({ upload: request })
            .setProtectedHeader({ alg: "HS256", typ: "JWT" })
            .setSubject(userId)
            .setIssuer("note")
            .setAudience(ticketAudience)
            .setIssuedAt()
            .setExpirationTime(expiresAt)
            .sign(createHash("sha256").update(this.config.AUTH_SECRET).digest());
        return { ticket, expiresAt: expiresAt.toISOString() };
    }

    /**
     * The bytes, against a ticket.
     *
     * The ticket is re-validated rather than trusted from the first call: this is a second request,
     * possibly on a second connection, and the only thing tying it to the first is the signature.
     * It must also be the *same person* — a ticket is not a bearer credential for somebody else's
     * upload, even though presenting it already needed `releases:write`.
     */
    async receive(userId: string, ticket: string, body: Readable): Promise<DesktopRelease> {
        let payload;
        try {
            ({ payload } = await jwtVerify(ticket, createHash("sha256").update(this.config.AUTH_SECRET).digest(), {
                issuer: "note",
                audience: ticketAudience,
                algorithms: ["HS256"]
            }));
        } catch {
            throw badRequest("That upload ticket is not valid any more. Ask for another and retry.");
        }
        if (payload.sub !== userId) {
            throw badRequest("That upload ticket belongs to somebody else");
        }
        const parsed = releaseUploadRequestSchema.safeParse(payload.upload);
        if (!parsed.success) {
            throw badRequest("That upload ticket is malformed");
        }
        return this.publish({ ...parsed.data, body, publishedBy: userId });
    }

    /**
     * Stores one artefact and the channel file that describes it.
     *
     * The upload is streamed and hashed **in one pass** — a release is a couple of hundred megabytes,
     * and reading it twice (once to store, once to digest) would either buffer it in this process or
     * fetch it back out of the store to hash it. A `PassThrough` tee costs neither.
     */
    async publish(input: PublishInput): Promise<DesktopRelease> {
        const expected = channelDigest(input.channelFile, input.fileName);
        const key = releaseKey(input.version, input.platform, input.fileName);

        const { size, sha512 } = await this.storeAndDigest(input, key);

        // The channel file is what the updater trusts; the artefact is what it downloads. If they
        // disagree the upgrade fails on a user's machine with a checksum error and no way to tell
        // whether the file or the metadata is wrong. Cheaper to refuse the upload.
        if (size !== input.size) {
            await this.storage.delete(key);
            throw badRequest(`Expected ${input.size} bytes of ${input.fileName} and received ${size}`);
        }
        if (expected && expected !== sha512) {
            await this.storage.delete(key);
            throw badRequest(
                `${input.fileName} does not match the digest in ${releaseChannelFile[input.platform]}. Upload the artefacts from one build.`
            );
        }

        // Read before the upsert, because the upsert is what destroys it. Re-publishing a version
        // after fixing the build may rename the artefact, and the row is the only thing that knew the
        // old name — once it has been overwritten the object is unreachable and unnameable.
        const [replaced] = await this.db
            .select()
            .from(desktopReleases)
            .where(and(eq(desktopReleases.version, input.version), eq(desktopReleases.platform, input.platform)))
            .limit(1);

        const row = await this.upsertRelease(input, size, sha512);

        this.log.info(
            { audit: "release.publish", version: input.version, platform: input.platform, size },
            "desktop release published"
        );

        // The artefact this one replaced, if re-publishing gave it a different name. The row for it
        // is gone — the upsert took it — so this is the last moment anything can name the object.
        if (replaced && replaced.fileName !== input.fileName) {
            await this.discard(releaseKey(replaced.version, replaced.platform, replaced.fileName));
        }
        await this.prune(input.platform, row!.id);

        return this.decorate(row!, undefined);
    }

    /**
     * Writes the artefact to the store and digests it in the same pass, through a `PassThrough` tee.
     * Answers the bytes actually received and their SHA-512, base64.
     */
    private async storeAndDigest(input: PublishInput, key: string): Promise<{ size: number; sha512: string }> {
        const hash = createHash("sha512");
        const toStore = new PassThrough();
        const toHash = new PassThrough();
        input.body.on("data", (chunk: Buffer) => {
            toStore.write(chunk);
            toHash.write(chunk);
        });
        input.body.on("end", () => {
            toStore.end();
            toHash.end();
        });
        input.body.on("error", (error) => {
            toStore.destroy(error);
            toHash.destroy(error);
        });

        let size = 0;
        const digesting = pipeline(toHash, async function (source) {
            for await (const chunk of source) {
                size += (chunk as Buffer).length;
                hash.update(chunk as Buffer);
            }
        });

        // A length the caller declared, which is what lets this stream rather than buffer. The store
        // refuses a body that turns out to be a different size, so a wrong number fails here.
        await Promise.all([this.storage.write(key, toStore, input.contentType, input.size), digesting]);
        const sha512 = hash.digest("base64");
        return { size, sha512 };
    }

    /** Inserts the release row, or replaces the one for the same version and platform. */
    private async upsertRelease(input: PublishInput, size: number, sha512: string) {
        const [row] = await this.db
            .insert(desktopReleases)
            .values({
                id: randomUUID(),
                version: input.version,
                platform: input.platform,
                fileName: input.fileName,
                size,
                sha512,
                contentType: input.contentType,
                channelFile: input.channelFile,
                nativeContract: input.nativeContract,
                notes: input.notes ?? null,
                publishedBy: input.publishedBy,
                publishedAt: new Date()
            })
            // Re-publishing a version after fixing the build is ordinary. Keeping both would make
            // "which one is 0.1.0" a question with two answers.
            .onConflictDoUpdate({
                target: [desktopReleases.version, desktopReleases.platform],
                set: {
                    fileName: input.fileName,
                    size,
                    sha512,
                    contentType: input.contentType,
                    channelFile: input.channelFile,
                    nativeContract: input.nativeContract,
                    notes: input.notes ?? null,
                    publishedBy: input.publishedBy,
                    publishedAt: new Date()
                }
            })
            .returning();
        return row;
    }

    /**
     * Drops every release for a platform except the one just published.
     *
     * **Only the newest per platform is kept.** An installer is a couple of hundred megabytes and
     * nothing ever asks for an older one: `latestPerPlatform` — which is what Settings → Desktop app
     * lists and what electron-updater's channel file names — has always answered with exactly one row
     * per platform, so every other row was storage for something unreachable. On the development
     * instance that had reached 5.06 GiB across 45 objects, four of them byte-identical AppImages,
     * against 12 MB of everything users had actually uploaded.
     *
     * **The consequence, stated plainly: there is no rolling back to the previous installer.** It was
     * never offered through the API, but it was on disk, and an operator who knew the key could have
     * reached for it. From here the way back from a bad release is to build the previous version again
     * and publish it — which the `publishedAt desc` rule already makes work, because publishing an
     * older version makes it the latest.
     *
     * Failures are logged and swallowed. A publish that stored its bytes and wrote its row has
     * succeeded; leaving an old object behind is a bucket that is larger than it should be, and
     * turning that into a failed upload would be the worse of the two.
     */
    private async prune(platform: ReleasePlatform, keep: string): Promise<void> {
        const stale = await this.db
            .select()
            .from(desktopReleases)
            .where(and(eq(desktopReleases.platform, platform), ne(desktopReleases.id, keep)));
        if (stale.length === 0) {
            return;
        }

        for (const row of stale) {
            // The object first, then the row: a row whose object is gone is a download that 404s,
            // and an object whose row is gone is billed for ever with nothing left that knows its key.
            if (await this.discard(releaseKey(row.version, row.platform, row.fileName))) {
                await this.db.delete(desktopReleases).where(eq(desktopReleases.id, row.id));
            }
        }
        this.log.info(
            { audit: "release.prune", platform, removed: stale.length },
            "removed desktop releases superseded by a newer one"
        );
    }

    /** Deletes one release object, reporting whether it went. */
    private async discard(key: string): Promise<boolean> {
        try {
            await this.storage.delete(key);
            return true;
        } catch (error) {
            this.log.warn({ err: error, key }, "could not delete a superseded release artefact");
            return false;
        }
    }

    /** The newest release for each platform, which is the whole of what anything asks for. */
    async latestPerPlatform(): Promise<DesktopRelease[]> {
        const rows = await this.db
            .select({ release: desktopReleases, publisher: users.displayName })
            .from(desktopReleases)
            .leftJoin(users, eq(users.id, desktopReleases.publishedBy))
            .orderBy(desc(desktopReleases.publishedAt));

        const newest = new Map<ReleasePlatform, DesktopRelease>();
        for (const row of rows) {
            const platform = row.release.platform;
            if (!newest.has(platform)) {
                newest.set(platform, this.decorate(row.release, row.publisher));
            }
        }
        return [...newest.values()];
    }

    async latestFor(platform: ReleasePlatform): Promise<DesktopRelease | undefined> {
        const [row] = await this.db
            .select({ release: desktopReleases, publisher: users.displayName })
            .from(desktopReleases)
            .leftJoin(users, eq(users.id, desktopReleases.publishedBy))
            .where(eq(desktopReleases.platform, platform))
            .orderBy(desc(desktopReleases.publishedAt))
            .limit(1);
        return row ? this.decorate(row.release, row.publisher) : undefined;
    }

    /** The stored `latest*.yml` for a platform: the feed electron-updater reads. */
    async channelFor(platform: ReleasePlatform): Promise<string> {
        const latest = await this.latestRow(platform);
        if (!latest) {
            throw notFound("This instance has no desktop release for that platform");
        }
        return latest.channelFile;
    }

    /** The artefact's bytes, by the file name the channel file names. */
    async open(
        platform: ReleasePlatform,
        fileName: string
    ): Promise<{ body: Readable; size: number; contentType: string }> {
        const [row] = await this.db
            .select()
            .from(desktopReleases)
            .where(and(eq(desktopReleases.platform, platform), eq(desktopReleases.fileName, fileName)))
            .limit(1);
        if (!row) {
            throw notFound("No such release file");
        }
        const stored = await this.storage.read(releaseKey(row.version, row.platform, row.fileName));
        return { body: stored.body, size: row.size, contentType: row.contentType };
    }

    private async latestRow(platform: ReleasePlatform) {
        const [row] = await this.db
            .select()
            .from(desktopReleases)
            .where(eq(desktopReleases.platform, platform))
            .orderBy(desc(desktopReleases.publishedAt))
            .limit(1);
        return row;
    }

    private decorate(row: typeof desktopReleases.$inferSelect, publisher: string | null | undefined): DesktopRelease {
        return {
            id: row.id,
            version: row.version,
            platform: row.platform,
            artifact: {
                name: row.fileName,
                size: row.size,
                sha512: row.sha512,
                contentType: row.contentType
            },
            nativeContract: row.nativeContract,
            publishedAt: row.publishedAt.toISOString(),
            publishedBy: publisher ?? null,
            notes: row.notes
        };
    }
}

/**
 * The digest electron-builder wrote for this file, read straight out of the channel file.
 *
 * Deliberately not a YAML parse. The file is four or five flat keys and a `files:` list, and the one
 * value being read is a base64 digest on its own line — a parser is a dependency and an attack
 * surface for a string match that cannot mean anything else. Returns undefined when the file does not
 * mention this artefact, which is a channel file for a different build and is caught by the caller.
 */
export function channelDigest(channelFile: string, fileName: string): string | undefined {
    const lines = channelFile.split("\n");
    // The top-level `sha512:` belongs to the file named by the top-level `path:`; inside `files:` each
    // entry carries its own `url:`/`sha512:` pair. Both shapes are "the name, then the digest".
    let seenName = false;
    for (const line of lines) {
        const trimmed = line.trim().replace(/^-\s*/, "");
        if (/^(path|url):\s*/.test(trimmed)) {
            seenName = trimmed.replace(/^(path|url):\s*/, "").trim() === fileName;
            continue;
        }
        if (seenName && /^sha512:\s*/.test(trimmed)) {
            return trimmed.replace(/^sha512:\s*/, "").trim();
        }
    }
    return undefined;
}
