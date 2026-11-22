import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { idSchema, url } from "@note/protocol";
import type { ContainerModel } from "./model.js";
import type { Logger } from "../logger.js";
import type { LocalStore } from "./store.js";
import type { LocalDocuments } from "../sync/documents.js";
import type { Session } from "../session.js";

/**
 * Writing the local copy out, and checking that it is worth having (ADR 0045).
 *
 * The "everything" setting is not a trash can — a deletion on the server is a deletion here — it is
 * for two situations that have nothing to do with mistakes: the server being down for days, and the
 * server not coming back. The first is answered by the copy simply working. This file is the second.
 *
 * ### What a snapshot is
 *
 * A directory, not an archive: readable with `ls`, restorable a file at a time, and diffable. In it:
 *
 * - `containers.json` — every container the copy knows about, **as it is**: its id, its place, and
 *   the `config` that says what it is *for*. A wiki with no address and an appointment with no date
 *   are rows, not containers (ADR 0045).
 * - `documents/<id>.loro` — the exact CRDT bytes. What restores, and what {@link Snapshots.absorb}
 *   reads back in.
 * - `documents/<id>.md` — the same document as text. **What survives if this software does not**,
 *   which is the whole reason the same document is written twice.
 * - `blobs/<blobId>` and `blobs.json` — the files. A `file` container without its bytes is a name.
 * - `manifest.json` — the format version, counts, the server it came from, whose copy it was, and a
 *   digest per file.
 *
 * ### And what a check is for
 *
 * A backup nobody has ever read is a hypothesis. The integrity pass opens every sealed value and
 * loads every document, and reports what it could not — which is the only way to find out that a key
 * changed or a file was truncated *before* the day it matters.
 */

/**
 * The format {@link Snapshots.write} produces, and the only one {@link Snapshots.read} accepts.
 *
 * **One, not two.** What ADR 0045 replaced had never been used — the buttons are desktop-only and
 * gated on an OS keyring, and the restore those directories fed could carry neither a document nor a
 * file nor a wiki's address — so there is no older shape to be compatible with and this is the first
 * format there has been.
 *
 * The number is here for the *next* change rather than the last one, and it earns its place by being
 * checked: a reader that meets a version it does not know refuses, so a directory written by a newer
 * installation is a sentence rather than a restore that quietly drops whatever the new version added.
 */
export const snapshotVersion = 1;

/** A directory that cannot be read as a snapshot, with the reason in words somebody can act on. */
export class UnreadableSnapshot extends Error {}

export interface SnapshotResult {
    directory: string;
    containers: number;
    documents: number;
    blobs: number;
    bytes: number;
}

export interface IntegrityResult {
    checked: number;
    unreadable: string[];
    documents: number;
    brokenDocuments: string[];
}

export interface StoredContainer {
    id: string;
    type: string;
    title: string;
    icon: string | null;
    parentId: string | null;
    updatedAt: string;
    /**
     * The source's own dates, where the container is mirrored from another system (ADR 0184).
     *
     * Carried because a restore can put them back — `POST /api/containers` takes them, as it takes
     * the id — and a copy restored without them would date nine years of mirrored mail by the
     * afternoon somebody pressed restore. Absent in a snapshot written before this existed.
     */
    sourceCreatedAt?: string | null;
    sourceUpdatedAt?: string | null;
    /**
     * What the container is *for* — a wiki's address, an appointment's start and end, a mirrored
     * page's upstream id (ADR 0045). `null` where the type has none.
     *
     * The platform strips every credential out of it before it is ever answered to anybody
     * (ADR 0010), so what is here is the half a person would otherwise have to remember and never
     * the half they have to retype.
     */
    config: Record<string, unknown> | null;
    /** Set on a link: the container it is a second name for. Without it a link cannot be made. */
    linkTo: string | null;
    color: string | null;
    /**
     * Who owned it on the old server. Kept so a restore can *say* how much of what it just pushed
     * was somebody else's, which is a thing the person doing it should be told rather than discover.
     */
    ownerId: string | null;
}

/** One file, as the snapshot holds it. `file` is filled in by {@link Snapshots.read}. */
export interface StoredBlob {
    id: string;
    containerId: string;
    sha256: string;
    size: number;
    contentType: string;
    safety: string;
    file: string;
}

interface ManifestFile {
    version: number;
    /** The account the copy belonged to. See {@link StoredContainer.ownerId}. */
    account: string | null;
    files: Record<string, string>;
}

/** Writes the copy out as a snapshot folder, reads one back, and checks one (ADR 0045). */
export class Snapshots {
    constructor(
        private readonly store: LocalStore,
        private readonly documents: LocalDocuments,
        private readonly session: Session,
        private readonly log: Logger,
        private readonly model: ContainerModel
    ) {}

    /**
     * Every container the copy holds, out of the model.
     *
     * This used to walk the response cache and pull out anything with an id, a type and a title —
     * its own copy of the harvest in `projection.ts`, and the two had drifted by four fields by the
     * time they were put together. There is one now, it is `containerSchema`, and its output is a
     * table this can select from.
     *
     * The set is also **smaller and more correct**. A snapshot is pushed into a fresh instance, so a
     * row that was only ever *mentioned* — a search hit, an embed card — would have been restored as
     * a container with no parent, no config and no link target. Those are excluded now; see
     * `database.ts` on `complete`.
     */
    async containers(): Promise<StoredContainer[]> {
        return (await this.model.all()).map((container) => ({
            id: container.id,
            type: container.type,
            title: container.title,
            icon: container.icon,
            parentId: container.parentId,
            updatedAt: container.updatedAt,
            sourceCreatedAt: container.sourceCreatedAt,
            sourceUpdatedAt: container.sourceUpdatedAt,
            // Taken as it was answered. The platform has already removed the credentials (ADR 0010),
            // so this is a wiki's address and never its password.
            config: container.config,
            linkTo: container.linkTo,
            color: container.color,
            ownerId: container.ownerId || null
        }));
    }

    /**
     * The files the copy holds, per container that references them (ADR 0045).
     *
     * Both halves come out of the response cache under the URLs a client would have asked with: the
     * listing says which blobs a container has, and the walk fetched each one's bytes. A blob nobody
     * ever fetched — the copy is only as complete as the copy is — is left out rather than recorded
     * as an empty file.
     */
    blobs(containers: readonly StoredContainer[]): { blob: StoredBlob; body: Buffer }[] {
        const found: { blob: StoredBlob; body: Buffer }[] = [];
        for (const container of containers) {
            const listing = this.store.get(url("containerBlobs", { id: container.id }));
            if (!listing) {
                continue;
            }
            let rows: Record<string, unknown>[];
            try {
                const parsed: unknown = JSON.parse(listing.body.toString("utf8"));
                rows = Array.isArray(parsed) ? (parsed as Record<string, unknown>[]) : [];
            } catch {
                continue;
            }
            for (const row of rows) {
                // An id that is not one, and the row names a file path: `blobs/${id}` is written
                // relative to the snapshot directory below. A listing is the server's answer, but the
                // rule is the same one `read` applies, so a snapshot cannot carry a name it would
                // then refuse.
                const id = typeof row.id === "string" && idSchema.safeParse(row.id).success ? row.id : undefined;
                const sha256 = typeof row.sha256 === "string" ? row.sha256 : undefined;
                if (!id || !sha256) {
                    continue;
                }
                const held = this.store.get(url("blobContent", { id }, { containerId: container.id }));
                if (!held) {
                    continue;
                }
                found.push({
                    blob: {
                        id,
                        containerId: container.id,
                        sha256,
                        size: typeof row.size === "number" ? row.size : held.body.length,
                        contentType: typeof row.contentType === "string" ? row.contentType : held.contentType,
                        safety: row.safety === "unsafe" ? "unsafe" : "safe",
                        file: ""
                    },
                    body: held.body
                });
            }
        }
        return found;
    }

    async write(directory: string): Promise<SnapshotResult> {
        const containers = await this.containers();
        const out: SnapshotOut = { directory, digests: {}, bytes: 0 };

        put(out, "containers.json", JSON.stringify(containers, null, 2));

        const documents = this.putDocuments(out, containers);

        const blobs = this.blobs(containers);
        putBlobs(out, blobs);

        put(
            out,
            "manifest.json",
            JSON.stringify(
                {
                    version: snapshotVersion,
                    // Deliberately not a timestamp made up here: the caller passes the moment in, so a
                    // snapshot written by a test is reproducible.
                    server: this.session.serverUrl() ?? null,
                    // Which account this is a copy of, so a restore can tell what was this person's
                    // from what somebody had shared with them (ADR 0045). An id from the old server,
                    // which is why it is only ever compared against `ownerId` out of the same copy.
                    account: this.session.user()?.id ?? null,
                    containers: containers.length,
                    documents,
                    blobs: blobs.length,
                    files: out.digests
                },
                null,
                2
            )
        );

        this.log.info({ directory, containers: containers.length, documents, blobs: blobs.length }, "wrote a snapshot");
        return { directory, containers: containers.length, documents, blobs: blobs.length, bytes: out.bytes };
    }

    /** Writes every content document the peer holds, as a Loro snapshot and as markdown; returns how many. */
    private putDocuments(out: SnapshotOut, containers: readonly StoredContainer[]): number {
        let documents = 0;
        for (const container of containers) {
            if (!this.documents.has(container.id, "content")) {
                continue;
            }
            const text = this.documents.text(container.id);
            put(out, `documents/${container.id}.loro`, Buffer.from(this.documents.snapshot(container.id, "content")));
            // The same thing as text. A Loro snapshot needs Loro; a markdown file needs nothing, and
            // in twenty years that is the difference between a backup and a directory of bytes.
            put(out, `documents/${container.id}.md`, text);
            documents += 1;
        }
        return documents;
    }

    /**
     * Takes a snapshot's documents into this machine's peer (ADR 0045).
     *
     * **This is what makes a restore carry words rather than titles.** The push itself has no second
     * write path for content — a container's document goes up the way every other edit does, because
     * this process is a peer and the server is told what it is missing (ADR 0042) — so a document
     * that is not *in* the peer is a document that is not going anywhere. On the machine that wrote
     * the snapshot it is already there; on the machine that reinstalled, or on the one that has the
     * external drive, it is here and nowhere else.
     *
     * A merge rather than a load: `apply` folds bytes into whatever the peer already holds, so
     * absorbing a snapshot twice, or absorbing one over a copy that has moved on, converges instead
     * of choosing.
     */
    absorb(directory: string): { documents: number; unreadable: string[] } {
        const from = join(directory, "documents");
        if (!existsSync(from)) {
            return { documents: 0, unreadable: [] };
        }
        const unreadable: string[] = [];
        let documents = 0;
        for (const entry of readdirSync(from)) {
            if (!entry.endsWith(".loro")) {
                continue;
            }
            const containerId = entry.slice(0, -".loro".length);
            try {
                /*
                 * **`applyLocal`, because on this machine it is local work.**
                 *
                 * The bytes came off a disk rather than off a socket, so no server has ever seen
                 * them — which is the whole case a snapshot exists for. Marked as unsent, they are
                 * offered upstream at the next welcome (`sync/documents.ts`, `unsent()`), which is
                 * the same push the restore's own `adopt` performs and does not depend on it.
                 */
                this.documents.applyLocal(containerId, "content", readFileSync(join(from, entry)));
                documents += 1;
            } catch (error) {
                this.log.warn({ err: error, containerId }, "a document in the snapshot could not be read");
                unreadable.push(entry);
            }
        }
        this.log.info({ directory, documents, unreadable: unreadable.length }, "took a snapshot's documents in");
        return { documents, unreadable };
    }

    /** Reads everything back and says what it could not. */
    async check(): Promise<IntegrityResult> {
        const unreadable: string[] = [];
        let checked = 0;
        for (const path of this.store.paths()) {
            checked += 1;
            // `get` opens the sealed value, and answers nothing for one it cannot — which is exactly
            // the failure this is looking for.
            if (!this.store.get(path)) {
                unreadable.push(path);
            }
        }

        const brokenDocuments: string[] = [];
        let documents = 0;
        for (const container of await this.containers()) {
            if (!this.documents.has(container.id, "content")) {
                continue;
            }
            documents += 1;
            try {
                this.documents.snapshot(container.id, "content");
            } catch {
                brokenDocuments.push(container.id);
            }
        }

        this.log.info({ checked, unreadable: unreadable.length, documents }, "checked the local copy");
        return { checked, unreadable, documents, brokenDocuments };
    }

    /** Reads a snapshot back, for a restore. Verifies the digests on the way. */
    static read(directory: string): {
        containers: StoredContainer[];
        blobs: StoredBlob[];
        damaged: string[];
        /** The account the copy belonged to, when the snapshot says. See {@link StoredContainer.ownerId}. */
        account: string | null;
    } {
        const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8")) as ManifestFile;
        if (manifest.version !== snapshotVersion) {
            throw new UnreadableSnapshot(
                `That snapshot is version ${manifest.version ?? "unknown"}, and this app reads version ` +
                    `${snapshotVersion}. A newer version of Note wrote it.`
            );
        }
        const damaged: string[] = [];
        for (const [relative, digest] of Object.entries(manifest.files)) {
            try {
                const file = inside(directory, relative);
                if (!file) {
                    damaged.push(relative);
                    continue;
                }
                const actual = createHash("sha256").update(readFileSync(file)).digest("hex");
                if (actual !== digest) {
                    damaged.push(relative);
                }
            } catch {
                damaged.push(relative);
            }
        }
        const containers = JSON.parse(readFileSync(join(directory, "containers.json"), "utf8")) as StoredContainer[];
        const blobs = (JSON.parse(readFileSync(join(directory, "blobs.json"), "utf8")) as StoredBlob[])
            // A row whose id is not one names a file that is not under `blobs/` — see {@link inside}.
            .filter((row) => idSchema.safeParse(row.id).success)
            .map((row) => ({ ...row, file: join(directory, "blobs", row.id) }))
            // A row whose bytes are damaged or missing is not offered to the restore: uploading them
            // would fail the platform's digest check anyway, and the manifest has already said which
            // file it was.
            .filter((row) => !damaged.includes(`blobs/${row.id}`) && existsSync(row.file));

        return { containers, blobs, damaged, account: manifest.account };
    }
}

/** A snapshot folder being written: where it is, and the digest and size of each file put in it. */
interface SnapshotOut {
    readonly directory: string;
    /** Relative path → SHA-256 of the file, hex: the manifest's `files`. */
    readonly digests: Record<string, string>;
    bytes: number;
}

/** Writes `body` at `relative` inside the snapshot folder, its directories made, and records its digest and size. */
function put(out: SnapshotOut, relative: string, body: Buffer | string): void {
    const file = join(out.directory, relative);
    mkdirSync(dirname(file), { recursive: true });
    const data = Buffer.from(body);
    writeFileSync(file, data);
    out.digests[relative] = createHash("sha256").update(data).digest("hex");
    out.bytes += data.length;
}

/** Writes each file once however many rows reference it, then `blobs.json` with every row. */
function putBlobs(out: SnapshotOut, blobs: readonly { blob: StoredBlob; body: Buffer }[]): void {
    // The files, once each however many containers reference them, and a row per reference.
    const written = new Set<string>();
    for (const { blob, body } of blobs) {
        if (written.has(blob.id)) {
            continue;
        }
        written.add(blob.id);
        put(out, `blobs/${blob.id}`, body);
    }
    put(
        out,
        "blobs.json",
        JSON.stringify(
            blobs.map(({ blob }) => ({ ...blob, file: undefined })),
            null,
            2
        )
    );
}

/**
 * The file a manifest entry names, or nothing when it is not inside the snapshot.
 *
 * A snapshot is a directory the person chose, and nothing says this app wrote it. `read` hands the
 * restore a path per manifest entry and per `blobs.json` row, and the restore reads that file and
 * uploads its bytes to the signed-in server with the row's container id — so a manifest entry of
 * `../../.ssh/id_rsa`, joined onto the directory, was a way for a snapshot somebody sent you to read
 * a file of yours and send it away, gated only by the digest the same snapshot declared. A name that
 * resolves outside the directory is reported as damaged, which is what a file nobody here wrote is.
 */
function inside(directory: string, relative: string): string | undefined {
    const base = resolve(directory);
    const file = resolve(base, relative);
    return file.startsWith(base + sep) ? file : undefined;
}
