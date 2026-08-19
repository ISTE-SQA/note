import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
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
 * - `containers.json` — every container the copy knows about, with the id it has.
 * - `documents/<id>.loro` — the exact CRDT bytes. What restores.
 * - `documents/<id>.md` — the same document as text. **What survives if this software does not**,
 *   which is the whole reason it is written twice.
 * - `manifest.json` — counts, the server it came from, when, and a digest per file.
 *
 * ### And what a check is for
 *
 * A backup nobody has ever read is a hypothesis. The integrity pass opens every sealed value and
 * loads every document, and reports what it could not — which is the only way to find out that a key
 * changed or a file was truncated *before* the day it matters.
 */

export interface SnapshotResult {
    directory: string;
    containers: number;
    documents: number;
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
}

export class Snapshots {
    constructor(
        private readonly store: LocalStore,
        private readonly documents: LocalDocuments,
        private readonly session: Session,
        private readonly log: Logger
    ) {}

    /**
     * Every container the copy has seen, from wherever it saw it.
     *
     * Harvested out of cached answers rather than kept in a table of its own, for the same reason the
     * copy is a response cache at all: there is one shape of truth about a container and it is the
     * platform's. A second table would be a second thing to keep in step.
     */
    containers(): StoredContainer[] {
        const found = new Map<string, StoredContainer>();
        for (const path of this.store.paths()) {
            const held = this.store.get(path);
            if (!held || !held.contentType.includes("json")) {
                continue;
            }
            try {
                for (const container of harvest(JSON.parse(held.body.toString("utf8")))) {
                    found.set(container.id, container);
                }
            } catch {
                // Not JSON after all, or not a shape with containers in it. Nothing to take.
            }
        }
        return [...found.values()];
    }

    write(directory: string): SnapshotResult {
        const containers = this.containers();
        const digests: Record<string, string> = {};
        let bytes = 0;

        const put = (relative: string, body: Buffer | string): void => {
            const file = join(directory, relative);
            mkdirSync(dirname(file), { recursive: true });
            const data = Buffer.from(body);
            writeFileSync(file, data);
            digests[relative] = createHash("sha256").update(data).digest("hex");
            bytes += data.length;
        };

        put("containers.json", JSON.stringify(containers, null, 2));

        let documents = 0;
        for (const container of containers) {
            if (!this.documents.has(container.id, "content")) {
                continue;
            }
            const doc = this.documents.open(container.id, "content");
            put(`documents/${container.id}.loro`, Buffer.from(this.documents.snapshot(container.id, "content")));
            // The same thing as text. A Loro snapshot needs Loro; a markdown file needs nothing, and
            // in twenty years that is the difference between a backup and a directory of bytes.
            put(`documents/${container.id}.md`, doc.getText("content").toString());
            documents += 1;
        }

        put(
            "manifest.json",
            JSON.stringify(
                {
                    // Deliberately not a timestamp made up here: the caller passes the moment in, so a
                    // snapshot written by a test is reproducible.
                    server: this.session.serverUrl() ?? null,
                    containers: containers.length,
                    documents,
                    files: digests
                },
                null,
                2
            )
        );

        this.log.info({ directory, containers: containers.length, documents }, "wrote a snapshot");
        return { directory, containers: containers.length, documents, bytes };
    }

    /** Reads everything back and says what it could not. */
    check(): IntegrityResult {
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
        for (const container of this.containers()) {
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
    static read(directory: string): { containers: StoredContainer[]; damaged: string[] } {
        const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8")) as {
            files: Record<string, string>;
        };
        const damaged: string[] = [];
        for (const [relative, digest] of Object.entries(manifest.files)) {
            try {
                const actual = createHash("sha256")
                    .update(readFileSync(join(directory, relative)))
                    .digest("hex");
                if (actual !== digest) {
                    damaged.push(relative);
                }
            } catch {
                damaged.push(relative);
            }
        }
        const containers = JSON.parse(readFileSync(join(directory, "containers.json"), "utf8")) as StoredContainer[];
        return { containers, damaged };
    }
}

/** Every container-shaped object anywhere in a cached answer, however it was wrapped. */
function harvest(value: unknown): StoredContainer[] {
    if (Array.isArray(value)) {
        return value.flatMap(harvest);
    }
    if (typeof value !== "object" || value === null) {
        return [];
    }
    const record = value as Record<string, unknown>;
    const found: StoredContainer[] = [];
    if (typeof record.id === "string" && typeof record.type === "string" && typeof record.title === "string") {
        found.push({
            id: record.id,
            title: record.title,
            type: record.type,
            icon: typeof record.icon === "string" ? record.icon : null,
            parentId: typeof record.parentId === "string" ? record.parentId : null,
            updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : new Date(0).toISOString()
        });
    }
    for (const nested of Object.values(record)) {
        if (Array.isArray(nested) || (typeof nested === "object" && nested !== null)) {
            found.push(...harvest(nested));
        }
    }
    return found;
}
