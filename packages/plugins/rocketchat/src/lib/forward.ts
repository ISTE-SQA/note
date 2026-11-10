import type { RoomRow } from "./rooms";

/**
 * The rooms a message can be forwarded to, as the forward dialog lists them (`ForwardDialog`).
 *
 * Pure, like the rail's own ordering (`rooms.ts`), because which rooms show and in what order is the
 * part that is easy to get wrong without anything looking broken.
 */
export type ForwardTarget = RoomRow;

/**
 * The rooms whose name matches `filter`, the most recently active first — the order a person looking
 * for "the room I was just in" scans — and by name after that, so rooms nobody has spoken in keep a
 * stable place instead of shuffling on every keystroke.
 */
export function forwardTargets(rooms: ForwardTarget[], filter: string): ForwardTarget[] {
    const needle = filter.trim().toLowerCase();
    return rooms
        .filter((room) => !needle || room.container.title.toLowerCase().includes(needle))
        .sort(
            (left, right) =>
                (Date.parse(right.info.lastAt) || 0) - (Date.parse(left.info.lastAt) || 0) ||
                left.container.title.localeCompare(right.container.title)
        );
}
