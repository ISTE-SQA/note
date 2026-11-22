/**
 * What both sides' hit and path queries **select**, and how a page of them becomes hits.
 *
 * The queries stay each side's own (see the package comment), but they answer in the same columns, so
 * turning those columns into the wire's `SearchHit` is one rule: a hit the desktop copy finds offline
 * must look exactly like the one the platform would have returned.
 *
 * The types are structural, so this package keeps depending on nothing; the result is assignable to
 * `@note/protocol`'s `SearchHit`.
 */

/** One ancestor in a hit's path, root first. */
export interface SearchPathEntry {
    id: string;
    title: string;
    type: string;
}

/** A row of the recursive walk up from each hit: one ancestor of the hit `origin`. */
export interface SearchPathRow extends SearchPathEntry {
    origin: string;
}

/** A row of the hit query. `rank` is text where the driver hands every column back as text. */
export interface SearchHitRow {
    container_id: string;
    type: string;
    title: string;
    icon: string | null;
    snippet: string;
    rank: number | string;
    updated_at: string;
    created_at: string;
}

/** A hit as the wire carries it (`SearchHit` in `@note/protocol`). */
export interface SearchHitFields {
    containerId: string;
    type: string;
    title: string;
    icon: string | null;
    path: SearchPathEntry[];
    snippet: string;
    rank: number;
    updatedAt: string;
    createdAt: string;
}

/**
 * Groups the walk's rows into each hit's path, in the order the rows arrive — the walk orders them
 * `by origin, depth desc`, which is root first. A hit with no ancestors has no entry.
 */
export function groupSearchPaths(rows: Iterable<SearchPathRow>): Map<string, SearchPathEntry[]> {
    const paths = new Map<string, SearchPathEntry[]>();
    for (const row of rows) {
        const path = paths.get(row.origin) ?? [];
        path.push({ id: row.id, title: row.title, type: row.type });
        paths.set(row.origin, path);
    }
    return paths;
}

/** One hit row as a hit: its path from `paths` (none is the empty path), no snippet as `""`. */
export function searchHitFromRow(row: SearchHitRow, paths: ReadonlyMap<string, SearchPathEntry[]>): SearchHitFields {
    return {
        containerId: row.container_id,
        type: row.type,
        title: row.title,
        icon: row.icon,
        path: paths.get(row.container_id) ?? [],
        snippet: row.snippet ?? "",
        rank: Number(row.rank),
        updatedAt: new Date(row.updated_at).toISOString(),
        createdAt: new Date(row.created_at).toISOString()
    };
}
