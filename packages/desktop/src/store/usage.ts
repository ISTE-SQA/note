/**
 * What this machine's copy holds, by container type (ADR 0163) — the local half of Settings → Storage.
 *
 * The store is keyed by what was asked for, not by container, so this is two steps with a join in
 * between that no single database can do: {@link LocalStore.held} sums the rows per container out of
 * SQLite, and the container table in the local index (PGlite) says what type each of those is.
 * {@link byType} is the step after both, kept pure so it can be tested without either database.
 */

/** What one container has on this machine: its answers and documents, and the files fetched for it. */
export interface HeldByContainer {
    containerId: string;
    documentBytes: number;
    fileBytes: number;
}

/** Rows that belong to no container. */
export interface HeldElsewhere {
    rows: number;
    bytes: number;
}

export interface LocalHeld {
    containers: HeldByContainer[];
    /** Plugin bundles (ADR 0102), which draw every container and belong to none of them. */
    code: HeldElsewhere;
    /** Listings that span containers, the account, the plugin registry, search answers. */
    other: HeldElsewhere;
}

export interface LocalTypeUsage {
    type: string;
    containers: number;
    documentBytes: number;
    fileBytes: number;
}

/** The IPC field. Optional for ever on the shell's side: an app older than it sends nothing. */
export interface LocalStorageReport {
    /** Largest first. */
    types: LocalTypeUsage[];
    /**
     * Held for containers the local index has no row for — a copy mid-walk, or a container the index
     * has since forgotten and the sweep has not reached. Said rather than dropped, so the parts add up.
     */
    unplaced: { containers: number; documentBytes: number; fileBytes: number };
    code: HeldElsewhere;
    other: HeldElsewhere;
    measuredAt: string;
}

/** What the copy holds, broken down by container type, for Settings → Storage. */
export function byType(held: LocalHeld, typeOf: ReadonlyMap<string, string>, now = new Date()): LocalStorageReport {
    const types = new Map<string, LocalTypeUsage>();
    const unplaced = { containers: 0, documentBytes: 0, fileBytes: 0 };
    for (const container of held.containers) {
        const type = typeOf.get(container.containerId);
        const into =
            type === undefined
                ? unplaced
                : (types.get(type) ??
                  types.set(type, { type, containers: 0, documentBytes: 0, fileBytes: 0 }).get(type)!);
        into.containers += 1;
        into.documentBytes += container.documentBytes;
        into.fileBytes += container.fileBytes;
    }
    return {
        types: [...types.values()].sort(
            (a, b) =>
                b.documentBytes + b.fileBytes - (a.documentBytes + a.fileBytes) ||
                b.containers - a.containers ||
                a.type.localeCompare(b.type)
        ),
        unplaced,
        code: held.code,
        other: held.other,
        measuredAt: now.toISOString()
    };
}
