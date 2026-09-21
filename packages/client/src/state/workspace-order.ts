import { foldTogether, moveViewGroup } from "@/state/layout";
import type { RailItem } from "@/state/rail";
import type { ViewGroup } from "@note/protocol";

/**
 * Reordering workspaces from the phone's lists (`useLongPressSort`), in the rail's own terms: a
 * workspace goes *after* another one (`moveViewGroup`), in a folder or at the top level. Nothing here
 * saves or unsaves a workspace — each list only ever reorders one half, as the rail does.
 */

/**
 * The strip: top-level tiles and folder boxes, in rail order. A tile moved there lands at the top
 * level, which is also how one leaves a folder. A folder moves as a whole, its members in their
 * order, keeping its name.
 */
export async function reorderRailItems(items: readonly RailItem[], from: number, to: number): Promise<void> {
    const moved = items[from];
    if (!moved) {
        return;
    }
    const rest = items.filter((_, index) => index !== from);
    const before = rest[to - 1];
    let after: string | null = before ? lastIdOf(before) : null;
    if (moved.kind === "group") {
        await moveViewGroup(moved.group.id, after, null);
        return;
    }
    for (const member of moved.members) {
        await moveViewGroup(member.id, after, moved.name);
        after = member.id;
    }
}

/**
 * The full list: every workspace of one half, flat, folder members in place. Dropped between two
 * members of a folder it joins that folder; dropped beside a member of its own folder it stays in it;
 * anywhere else it comes out at the top level.
 */
export async function reorderGroups(groups: readonly ViewGroup[], from: number, to: number): Promise<void> {
    const moved = groups[from];
    if (!moved) {
        return;
    }
    const rest = groups.filter((_, index) => index !== from);
    const previous = rest[to - 1];
    const next = rest[to];
    const folder =
        previous?.folder && previous.folder === next?.folder
            ? previous.folder
            : moved.folder && (previous?.folder === moved.folder || next?.folder === moved.folder)
              ? moved.folder
              : null;
    await moveViewGroup(moved.id, previous?.id ?? null, folder);
}

/**
 * The strip, dropped **onto** an item: the rail's "put these together". On a tile the two become a
 * folder (`foldTogether`, one call, because the folder must never be seen with one member); on a
 * folder the tile joins it at the end. A folder carried onto something does nothing — folders do not
 * nest, on the rail either.
 */
export async function dropOnRailItem(items: readonly RailItem[], from: number, target: number): Promise<void> {
    const moved = items[from];
    const onto = items[target];
    if (!moved || !onto || moved.kind !== "group") {
        return;
    }
    if (onto.kind === "folder") {
        await moveViewGroup(moved.group.id, onto.members.at(-1)?.id ?? null, onto.name);
        return;
    }
    await foldTogether(moved.group.id, onto.group.id);
}

/**
 * The full list, dropped onto a row: onto a member of a folder it joins that folder after it, onto a
 * workspace at the top level the two become a folder. Onto its own folder's member, nothing changes.
 */
export async function dropOnGroup(groups: readonly ViewGroup[], from: number, target: number): Promise<void> {
    const moved = groups[from];
    const onto = groups[target];
    if (!moved || !onto) {
        return;
    }
    if (onto.folder) {
        if (onto.folder !== moved.folder) {
            await moveViewGroup(moved.id, onto.id, onto.folder);
        }
        return;
    }
    await foldTogether(moved.id, onto.id);
}

function lastIdOf(item: RailItem): string | null {
    return item.kind === "folder" ? (item.members.at(-1)?.id ?? null) : item.group.id;
}
