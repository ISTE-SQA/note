import { isLocalGroupId } from "@/lib/local-view-groups";
import { api } from "@/state/auth";
import { reportFailure } from "@/state/failure-toast";
import { adopt, patchGroup, persistLocal } from "@/state/layout/persistence";
import { groupsById, viewGroups } from "@/state/layout/store";
import { between } from "@note/container-model";
import type { ViewGroup } from "@note/protocol";

/**
 * Where a workspace sits on the rail: the folder it is filed under, and its place in the order.
 *
 * A module of its own because folders carry an invariant the rest of the store never has to think
 * about — a folder of one is dissolved — and every write here is arranged around keeping it, with the
 * tidying up done once at the end of a gesture rather than after each write.
 */

// --- folders ----------------------------------------------------------------------------------------

/**
 * Files a group under a folder, or takes it out of one.
 *
 * A folder is its name and nothing else (see the DTO): these two calls are the whole of the model, and
 * a folder that loses its last member stops existing because nothing is left carrying the name.
 */
export async function setViewGroupFolder(id: string, folder: string | null): Promise<void> {
    await fileUnder(id, folder);
    await dissolveThinFolders();
}

/** The write on its own, without the tidying up — for the callers that do several of these at once. */
async function fileUnder(id: string, folder: string | null): Promise<void> {
    await patchGroup(id, { folder }, (group) => ({ ...group, folder }), "Could not move that workspace");
}

/**
 * A folder that is down to one member stops being a folder, and its last member becomes a tile again.
 *
 * A folder exists to say "these belong together", and one thing cannot belong with itself: a box drawn
 * around a single workspace costs a click to reach what it holds and says nothing in exchange. The
 * state is reachable by ordinary use — drag the second of two out, delete it, and the box stays behind
 * with the survivor hidden inside it — so it is undone rather than defended against.
 *
 * It writes through `fileUnder` rather than through the exported call, which is what keeps this from
 * calling itself.
 */
export async function dissolveThinFolders(): Promise<void> {
    const members = new Map<string, ViewGroup[]>();
    for (const group of viewGroups.value) {
        if (group.folder) {
            const filed = members.get(group.folder) ?? [];
            filed.push(group);
            members.set(group.folder, filed);
        }
    }
    const alone = [...members.values()].filter((filed) => filed.length === 1).map((filed) => filed[0]!);
    await Promise.all(alone.map((group) => fileUnder(group.id, null)));
}

/**
 * Renames a folder, which means renaming it on every group filed under it.
 *
 * All of them first, and the tidying up once at the end: a rename applied one member at a time passes
 * through a moment where half the members carry the old name and half the new, and pruning in that
 * moment would read a two-member folder as two folders of one and dissolve the pair.
 */
export async function renameViewGroupFolder(from: string, to: string): Promise<void> {
    const name = to.trim();
    const members = viewGroups.value.filter((group) => group.folder === from);
    await Promise.all(members.map((group) => fileUnder(group.id, name || null)));
    await dissolveThinFolders();
}

/**
 * A name nothing else is using, for a folder that is being made right now.
 *
 * "Folder", then "Folder 2", and so on: the names are what identifies a folder, so two folders called
 * the same thing would silently be one folder — which is the single way this model can go wrong, and
 * the only place that has to care about it.
 */
function freshFolderName(base = "Folder"): string {
    const taken = new Set(viewGroups.value.map((group) => group.folder).filter(Boolean));
    if (!taken.has(base)) {
        return base;
    }
    for (let index = 2; index < 500; index += 1) {
        const candidate = `${base} ${index}`;
        if (!taken.has(candidate)) {
            return candidate;
        }
    }
    return `${base} ${crypto.randomUUID().slice(0, 4)}`;
}

/**
 * Moves a group in the rail: after `afterId`, or to the front when that is null.
 *
 * The rail's order is a fractional index like every other order in this product, so a move is one new
 * key rather than a renumbering — and the same call works for a group that lives on the server and one
 * that lives in this browser, because only the transport differs.
 */
export async function moveViewGroup(id: string, afterId: string | null, folder?: string | null): Promise<void> {
    await place(id, afterId, folder);
    // Dragging the second-to-last tile out of a box is this call, so the box it left is checked here
    // as well as in `setViewGroupFolder`.
    await dissolveThinFolders();
}

/**
 * Puts two workspaces in a folder together — the gesture from a phone's home screen, and the one
 * operation here that is **two writes with an invariant between them**.
 *
 * It has to be one call for that reason. Filing the target and then moving the dragged one under the
 * same name passes through a moment where exactly one workspace carries it, and a moment is all
 * `dissolveThinFolders` needs to decide there is no folder there and take the name off again: the box
 * appeared and vanished within the drop, which is a folder that "does not work" and no error anywhere.
 * So the writes happen through {@link place}, which does not tidy up, and the tidying happens once at
 * the end when both members are in.
 */
export async function foldTogether(id: string, withId: string, name?: string): Promise<void> {
    const dragged = groupsById.get(id);
    const target = groupsById.get(withId);
    if (!dragged || !target || id === withId) {
        return;
    }
    // The name *is* the folder's identity, so joining the one the target is already in beats making a
    // second box of the same two workspaces.
    const folder = target.folder ?? name ?? freshFolderName();
    if (!target.folder) {
        await fileUnder(target.id, folder);
    }
    await place(id, withId, folder);
    await dissolveThinFolders();
}

/** The move itself, with no tidying up after it: for the callers that make more than one write. */
async function place(id: string, afterId: string | null, folder?: string | null): Promise<void> {
    const group = groupsById.get(id);
    if (!group) {
        return;
    }
    /*
     * "Put it after itself" is what letting go of a drag that went nowhere looks like.
     *
     * A tile dropped on the run below the last one lands after the last one, and when the tile *is*
     * the last one that is itself; the same happens either side of the tile it was picked up from. The
     * order does not change in any of those, but the server refuses the request outright, so a gesture
     * whose whole meaning was "never mind" answered with an error toast. It is not a move; it is
     * nothing, and nothing is what it now does.
     */
    if (afterId === id) {
        if (folder !== undefined && folder !== group.folder) {
            await fileUnder(id, folder);
        }
        return;
    }
    const ordered = viewGroups.value.filter((other) => other.id !== id);
    const index = afterId ? ordered.findIndex((other) => other.id === afterId) : -1;
    const before = index >= 0 ? (ordered[index]?.sortKey ?? null) : null;
    const after = ordered[index + 1]?.sortKey ?? null;
    const sortKey = between(before, after);
    const moved: ViewGroup = { ...group, sortKey, ...(folder !== undefined ? { folder } : {}) };
    groupsById.set(id, moved);

    if (isLocalGroupId(id)) {
        persistLocal();
        return;
    }
    try {
        await api.reorderViewGroup(id, afterId);
        if (folder !== undefined) {
            adopt(await api.updateViewGroup(id, { folder }));
        }
    } catch (error) {
        groupsById.set(id, group);
        reportFailure("Could not move that workspace", error);
    }
}
