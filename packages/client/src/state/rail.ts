import type { ViewGroup } from "@note/protocol";
import { reactive, ref } from "vue";

/**
 * The rail's own state: what is being dragged along it, and which folders are open (Note.md §6.1).
 *
 * A **folder** is a box in the rail holding several view groups, the way a server folder works in
 * Discord — collapsed it shows a quarter-size grid of what is inside, and clicking it opens the box in
 * place rather than navigating anywhere. It exists because a rail is a single column: past about eight
 * workspaces the thing you are looking for is below the fold, and the answer everyone has landed on is
 * to let people put related ones in a box together.
 *
 * The folder itself is nothing but a **name on each group** (`ViewGroup.folder`) — see the protocol.
 * So this module holds no folder objects either: it groups the list, and remembers which names are
 * open in this browser.
 */

/** How many members a collapsed folder previews. Four, in a 2×2 grid, because that is what fits. */
export const FOLDER_PREVIEW = 4;

const storageKey = "note.rail-folders";

/** Folder names this browser has open. Where a folder is open is a property of the window, not the user. */
const open = reactive(new Set<string>(readOpen()));

function readOpen(): string[] {
    try {
        const raw = window.localStorage.getItem(storageKey);
        const parsed: unknown = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed.filter((name): name is string => typeof name === "string") : [];
    } catch {
        // Storage can be denied outright; a rail whose folders all start closed is a working rail.
        return [];
    }
}

function persist(): void {
    try {
        window.localStorage.setItem(storageKey, JSON.stringify([...open]));
    } catch {
        // As above: nothing here is worth failing a render over.
    }
}

/** Whether the rail folder with this name is expanded in this browser. */
export function folderOpen(name: string): boolean {
    return open.has(name);
}

/** Expands or collapses a rail folder, remembered in local storage for this browser. */
export function toggleFolder(name: string): void {
    if (!open.delete(name)) {
        open.add(name);
    }
    persist();
}

/** Expands a rail folder if it is not already — used when a drop or an activation lands inside it. */
export function openFolder(name: string): void {
    if (!open.has(name)) {
        open.add(name);
        persist();
    }
}

// --- what the rail draws --------------------------------------------------------------------------

export interface RailFolderItem {
    kind: "folder";
    /** The name, which is also the identity: two groups are in one folder when this matches. */
    name: string;
    members: ViewGroup[];
}

export interface RailGroupItem {
    kind: "group";
    group: ViewGroup;
}

export type RailItem = RailFolderItem | RailGroupItem;

/**
 * One section of the rail — the saved layouts, or the open ones — as the boxes and tiles to draw.
 *
 * A folder takes the position of its **first** member, so opening and closing one never moves anything
 * else in the column: the box is where the first thing in it was. Members keep the order they already
 * had, which is the same fractional index every other order in this product uses.
 *
 * **A box is never drawn around one tile.** `dissolveThinFolders` takes the name off the last member
 * of a folder, which is the durable half of this rule; this is the other half, and it is needed
 * because the two sections are laid out separately — a folder with one member saved and one member
 * open is two members by the data and one tile each by the eye.
 */
export function railItems(groups: readonly ViewGroup[]): RailItem[] {
    const items: RailItem[] = [];
    const folders = new Map<string, RailFolderItem>();
    for (const group of groups) {
        const name = group.folder;
        if (!name) {
            items.push({ kind: "group", group });
            continue;
        }
        const existing = folders.get(name);
        if (existing) {
            existing.members.push(group);
            continue;
        }
        const folder: RailFolderItem = { kind: "folder", name, members: [group] };
        folders.set(name, folder);
        items.push(folder);
    }
    return items.map((item) => (item.kind === "folder" && item.members.length === 1 ? tileOf(item) : item));
}

/** The one member of a folder that is not a folder any more, as the tile it is drawn as. */
function tileOf(folder: RailFolderItem): RailGroupItem {
    return { kind: "group", group: folder.members[0]! };
}

// --- dragging a tile along the rail -----------------------------------------------------------------

/**
 * A view group is not a container, so it does not ride the shell's container flavour (ADR 0012): a
 * drop target that accepts containers must not accept a workspace by accident. The id rides in the ref
 * as well as in `dataTransfer` for the usual reason — `getData` reads as empty during `dragover`, and
 * every target has to decide what it will do long before the drop.
 */
export const viewGroupDragType = "application/x-note-view-group";

export const draggingGroupId = ref<string | undefined>(undefined);

/** Which half of the rail the workspace in the air came from. See {@link railAccepts}. */
const draggingSaved = ref<boolean | undefined>(undefined);

/**
 * Starts dragging a workspace tile: records which one and which half of the rail it came from, and puts
 * its id on the `dataTransfer` under {@link viewGroupDragType}.
 */
export function beginGroupDrag(event: DragEvent, group: ViewGroup): void {
    draggingGroupId.value = group.id;
    draggingSaved.value = group.pinned;
    if (!event.dataTransfer) {
        return;
    }
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData(viewGroupDragType, group.id);
    event.dataTransfer.setData("text/plain", group.name || "Workspace");
}

/** Clears the drag state {@link beginGroupDrag} set; called on `dragend`, whether or not anything accepted it. */
export function endGroupDrag(): void {
    draggingGroupId.value = undefined;
    draggingSaved.value = undefined;
}

/**
 * **The two halves of the rail do not mix.** A saved workspace can be reordered and filed among the
 * saved ones, an unsaved one among the unsaved ones, and no drag crosses between them.
 *
 * Whether a workspace is saved is decided by "Save workspace" and by nothing else (ADR 0008), so the
 * split is a *reading* of what the tiles are rather than two bins to sort them into. Crossing used to
 * pin or unpin, which meant the ordinary way out of a folder — drag it downwards into open space —
 * silently threw away the layout the account was holding.
 *
 * A target in the wrong half does not merely refuse the drop: it must not cancel the event either, so
 * the pointer says "no" the whole way across it, and it must draw no insertion line and no ring. A blue
 * marker under a drop that will not happen is worse than no marker at all.
 *
 * `undefined` while nothing of ours is being dragged, and for a drag that began in another window,
 * where the payload is unreadable until the drop — in which case everything accepts and the drop
 * itself is the backstop (`taken`).
 */
export function railAccepts(saved: boolean): boolean {
    return draggingSaved.value === undefined || draggingSaved.value === saved;
}

/** Whether this drag is a rail tile — answerable during `dragover`, where the payload is not. */
export function isGroupDrag(event: DragEvent): boolean {
    return event.dataTransfer?.types.includes(viewGroupDragType) === true;
}

/**
 * The id of the workspace being dragged, from the `dataTransfer` if it can be read and from the ref during
 * `dragover`, when it cannot.
 */
export function groupDragPayload(event: DragEvent): string | undefined {
    return event.dataTransfer?.getData(viewGroupDragType) || draggingGroupId.value;
}

/**
 * What a drop on a rail tile means: land above it, land below it, or go *in* with it.
 *
 * The same three the sidebar's rows offer, turned on their side, and for the same reason — a rail is a
 * column, so the answer is in how far down the tile the pointer is. The middle meaning "these two
 * become a folder" is the gesture from a phone's home screen, and it is why the edges have to be
 * generous: the two things a drop can do here are very different, and the one that rearranges twelve
 * workspaces into a box is the one that must not happen by accident.
 */
export type RailDropSide = "before" | "on" | "after";

/** How much of a tile, top and bottom, means "beside it" rather than "in it". */
const edge = 0.3;

/**
 * Where on a rail tile a drag event is, as before / on / after. See the comment above for why the edges
 * are generous; with `middle: false` there is no "on".
 */
export function railSideAt(event: DragEvent, options: { middle: boolean } = { middle: true }): RailDropSide {
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const ratio = rect.height > 0 ? (event.clientY - rect.top) / rect.height : 0.5;
    if (!options.middle) {
        // Inside an open folder there is no folder to make, so the whole tile is the two edges.
        return ratio < 0.5 ? "before" : "after";
    }
    if (ratio < edge) {
        return "before";
    }
    return ratio > 1 - edge ? "after" : "on";
}
