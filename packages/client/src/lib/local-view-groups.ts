import { validateLayout, type Layout, type ViewGroup } from "@note/protocol";

/**
 * The view groups that live in this browser and nowhere else (Note.md §6.1).
 *
 * A **pinned** group is a saved layout: it is on the server, it survives being closed, and it is the
 * same layout on every machine you sign in from. An **unpinned** one is not a document at all — it is
 * where this window happens to be pointing right now, and pushing that to the server means the tabs
 * you opened on a laptop reorganise the desktop you left running. So unpinned groups are kept here:
 * they survive a reload, because that is the same browser looking at the same work, and they go no
 * further.
 *
 * Only the transport differs. The store in `state/layout.ts` treats both kinds identically otherwise,
 * which is what makes {@link saveViewGroupAsPinned} a one-way trip from here to the API rather than a
 * different sort of group.
 *
 * Everything read back is treated as hostile: it is JSON a user can edit, from a version of the app
 * that may be older than this one. {@link reviveGroup} drops what it cannot make sense of rather than
 * throwing, because a browser whose shell will not start until its local storage is cleared by hand is
 * worse than one that has forgotten which tabs were open.
 */

const storagePrefix = "note.view-groups";

/** Keyed by user: two accounts in one browser are two sets of open tabs, not one shared set. */
function keyFor(userId: string): string {
    return `${storagePrefix}.${userId}`;
}

/**
 * Local ids are deliberately not uuids. The server's are, so the prefix is a total function from an id
 * to which side of the wire it belongs on — and a local id that ever reached the API would be a 404
 * rather than something that quietly wrote to somebody else's row.
 */
export function newLocalGroupId(): string {
    return `local-${crypto.randomUUID()}`;
}

export function isLocalGroupId(id: string): boolean {
    return id.startsWith("local-");
}

export function readLocalGroups(userId: string): ViewGroup[] {
    let raw: string | null;
    try {
        raw = window.localStorage.getItem(keyFor(userId));
    } catch {
        // Storage can be denied outright (private mode, a blocked third-party context). The shell
        // still works; it just starts every session with a fresh group.
        return [];
    }
    if (!raw) {
        return [];
    }
    try {
        const parsed: unknown = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.map(reviveGroup).filter((group): group is ViewGroup => !!group) : [];
    } catch {
        return [];
    }
}

export function writeLocalGroups(userId: string, groups: readonly ViewGroup[]): void {
    try {
        if (groups.length === 0) {
            window.localStorage.removeItem(keyFor(userId));
        } else {
            window.localStorage.setItem(keyFor(userId), JSON.stringify(groups));
        }
    } catch {
        // Out of quota, or storage denied. Nothing to do and nothing to say: the groups are still in
        // memory and this session is unaffected.
    }
}

/** Whatever came out of storage, as a group — or `undefined` if it is not one. */
function reviveGroup(value: unknown): ViewGroup | undefined {
    if (typeof value !== "object" || value === null) {
        return undefined;
    }
    const candidate = value as Record<string, unknown>;
    if (typeof candidate.id !== "string" || !isLocalGroupId(candidate.id)) {
        return undefined;
    }
    const layout = candidate.layout as Layout | undefined;
    // The one check that matters. A layout that is not a tree would be rejected by the server if it
    // were ever pinned, and would send the pure tree functions round a cycle before that.
    if (!layout || typeof layout !== "object" || !Array.isArray(layout.nodes) || validateLayout(layout)) {
        return undefined;
    }
    const timestamp = new Date().toISOString();
    return {
        id: candidate.id,
        name: typeof candidate.name === "string" ? candidate.name : "Workspace",
        icon: typeof candidate.icon === "string" ? candidate.icon : null,
        // Not read back from storage: a pinned group is one the server has, so a local row claiming to
        // be pinned is a row that lost its way, and the rail would list it as a saved layout that no
        // other machine has ever heard of.
        pinned: false,
        open: candidate.open !== false,
        sortKey: typeof candidate.sortKey === "string" ? candidate.sortKey : "a0",
        folder: typeof candidate.folder === "string" && candidate.folder.length > 0 ? candidate.folder : null,
        layout,
        lastActiveAt: text(candidate.lastActiveAt) ?? timestamp,
        createdAt: text(candidate.createdAt) ?? timestamp,
        updatedAt: text(candidate.updatedAt) ?? timestamp
    };
}

function text(value: unknown): string | undefined {
    return typeof value === "string" && value.length > 0 ? value : undefined;
}
