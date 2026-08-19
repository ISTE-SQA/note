import { DatabaseSync } from "node:sqlite";
import type { SearchResponse } from "@note/protocol";
import type { Logger } from "../logger.js";
import type { LocalStore } from "./store.js";
import type { LocalDocuments } from "../sync/documents.js";

/**
 * Searching what this machine has, when there is no server (ADR 0044).
 *
 * The platform's search is Postgres `tsvector` behind one ACL join (D6), and none of that is here.
 * What is here is what the copy holds: the containers this account has looked at, and the text of the
 * documents this peer is a peer of. So the honest description of this feature is **"find it in what
 * you have"**, and the shell says so on the results rather than letting them look like the server's.
 *
 * ### Why the index is in memory
 *
 * [ADR 0041](0041-the-local-copy.md) seals every value in the local copy, and an FTS index over
 * sealed text is not an index — the whole point of one is that the words are readable. Writing it to
 * disk in the clear would quietly undo the thing the person asked for when they chose to keep a copy.
 *
 * So it is built in memory, on the first offline search, from the copy and the documents; it costs a
 * pass over what is stored and it is gone when the process is. That is the right trade for something
 * used when the network is not there: rare, and never on the critical path of anything else.
 */

const schema = `
create virtual table page using fts5(container_id unindexed, type unindexed, title, body, tokenize = 'unicode61');
create table meta (container_id text primary key, title text, type text, icon text, updated_at text) strict;
`;

export class LocalSearch {
    private db: DatabaseSync | undefined;
    private builtAt = 0;

    constructor(
        private readonly store: LocalStore,
        private readonly documents: LocalDocuments,
        private readonly log: Logger
    ) {}

    /** Throws away the index, so the next search rebuilds it. Cheap: it is only memory. */
    invalidate(): void {
        this.db?.close();
        this.db = undefined;
    }

    /**
     * Answers a search out of what is here.
     *
     * The query shape is the platform's, so the shell needs no second code path — but only `q`,
     * `type` and `limit` are honoured. A subtree filter and a date range would each need a structure
     * this index does not have, and answering them wrongly is worse than not offering them: the
     * results carry `offline`, and a filter silently ignored would make them look like a smaller
     * answer rather than a different question.
     */
    search(query: { q: string; type: string[]; limit: number; offset: number }): SearchResponse {
        const db = this.build();
        const terms = query.q.trim();
        if (terms === "") {
            // Same rule as the server's: no words is "the most recent", not "nothing".
            const rows = db
                .prepare(
                    `select container_id, title, type, icon, updated_at from meta
                     order by updated_at desc limit ? offset ?`
                )
                .all(query.limit + 1, query.offset) as unknown as MetaRow[];
            return this.page(
                rows.map((row) => ({ ...row, snippet: "", rank: 0 })),
                query.limit
            );
        }

        const rows = db
            .prepare(
                `select page.container_id as container_id,
                        meta.title as title,
                        meta.type as type,
                        meta.icon as icon,
                        meta.updated_at as updated_at,
                        snippet(page, 3, '<mark>', '</mark>', '…', 12) as snippet,
                        bm25(page) as rank
                 from page join meta on meta.container_id = page.container_id
                 where page match ?
                 order by rank limit ? offset ?`
            )
            .all(escape(terms), query.limit + 1, query.offset) as unknown as (MetaRow & {
            snippet: string;
            rank: number;
        })[];

        const filtered = query.type.length > 0 ? rows.filter((row) => query.type.includes(row.type)) : rows;
        return this.page(filtered, query.limit);
    }

    // --- internals --------------------------------------------------------------------------------

    private page(rows: (MetaRow & { snippet: string; rank: number })[], limit: number): SearchResponse {
        const hasMore = rows.length > limit;
        return {
            hits: rows.slice(0, limit).map((row) => ({
                containerId: row.container_id,
                type: row.type,
                title: row.title,
                icon: row.icon,
                // The path needs the tree, and the tree offline is whatever the copy happens to hold.
                // An empty path is honest; a wrong one is not.
                path: [],
                snippet: row.snippet,
                // Lower `bm25` is better, and the platform's rank is the other way round. Flipped
                // here so a caller sorting by rank does not have to know which search answered.
                rank: -row.rank,
                updatedAt: row.updated_at
            })),
            hasMore
        };
    }

    private build(): DatabaseSync {
        if (this.db) {
            return this.db;
        }
        const started = Date.now();
        const db = new DatabaseSync(":memory:");
        db.exec(schema);

        const containers = new Map<string, Container>();
        // Every container the copy has seen, wherever it saw it: a container fetched on its own, and
        // every child of every listing. The listings are where most of them come from.
        for (const path of this.store.paths()) {
            const held = this.store.get(path);
            if (!held || !held.contentType.includes("json")) {
                continue;
            }
            let parsed: unknown;
            try {
                parsed = JSON.parse(held.body.toString("utf8"));
            } catch {
                continue;
            }
            for (const container of harvest(parsed)) {
                containers.set(container.id, container);
            }
        }

        const meta = db.prepare("insert or replace into meta values (?, ?, ?, ?, ?)");
        const page = db.prepare("insert into page (container_id, type, title, body) values (?, ?, ?, ?)");
        for (const container of containers.values()) {
            meta.run(container.id, container.title, container.type, container.icon, container.updatedAt);
            // The body is the document this peer holds, when it holds one. A container whose text
            // lives somewhere this machine has never been is findable by its title and no further —
            // which is the difference between this and the server's index, stated rather than hidden.
            const body = this.documents.has(container.id, "content")
                ? this.documents.open(container.id, "content").getText("content").toString()
                : "";
            page.run(container.id, container.type, container.title, body);
        }

        this.db = db;
        this.builtAt = Date.now();
        this.log.info({ containers: containers.size, ms: this.builtAt - started }, "built the offline index");
        return db;
    }
}

interface MetaRow {
    container_id: string;
    title: string;
    type: string;
    icon: string | null;
    updated_at: string;
}

interface Container {
    id: string;
    title: string;
    type: string;
    icon: string | null;
    updatedAt: string;
}

/** Every container-shaped object anywhere in a cached answer, however it was wrapped. */
function harvest(value: unknown): Container[] {
    if (Array.isArray(value)) {
        return value.flatMap(harvest);
    }
    if (typeof value !== "object" || value === null) {
        return [];
    }
    const record = value as Record<string, unknown>;
    const found: Container[] = [];
    if (typeof record.id === "string" && typeof record.type === "string" && typeof record.title === "string") {
        found.push({
            id: record.id,
            title: record.title,
            type: record.type,
            icon: typeof record.icon === "string" ? record.icon : null,
            updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : new Date(0).toISOString()
        });
    }
    // `{ items: [...] }` is what a page of children looks like; anything else nested is followed too,
    // because a cached answer's shape is the platform's business and this should not have to track it.
    for (const nested of Object.values(record)) {
        if (Array.isArray(nested) || (typeof nested === "object" && nested !== null)) {
            found.push(...harvest(nested));
        }
    }
    return found;
}

/**
 * Turns what a person typed into something FTS5 will accept.
 *
 * Every term is quoted, which makes it a literal: an apostrophe, a hyphen or a stray `"` in a search
 * box is a search, not a syntax error and certainly not an injection. A trailing `*` on the last term
 * keeps prefix matching, which is what makes a search box feel alive as it is typed into.
 */
function escape(query: string): string {
    const terms = query
        .split(/\s+/)
        .filter(Boolean)
        .map((term) => `"${term.replaceAll('"', '""')}"`);
    if (terms.length === 0) {
        return '""';
    }
    return `${terms.slice(0, -1).join(" ")} ${terms[terms.length - 1]}*`.trim();
}
