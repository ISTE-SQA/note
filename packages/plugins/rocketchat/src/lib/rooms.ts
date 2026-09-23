import { readRoom, type RoomInfo } from "./config";
import type { Container } from "@note/protocol";

/**
 * The rail's shape: RocketChat's three sections, in RocketChat's order.
 *
 * Pure, and separate from the view, because "which section is this room in and where does it sort"
 * is the kind of rule that is easy to get wrong and impossible to see wrong in a screenshot — a
 * discussion filed under Channels looks exactly like a channel with a strange name.
 */

export interface RoomRow {
    container: Container;
    info: RoomInfo;
}

export interface Section {
    group: string;
    title: string;
    icon: string;
    rooms: RoomRow[];
}

/**
 * The one section a flat list is. Named rather than empty because `windowOf` and `drawnIndexOf` key
 * on `group`, and because a fold state saved against it would be a fold nothing can undo.
 */
export const FLAT = "all";

/** Section order and titles. Discussions first, as RocketChat's own sidebar has them. */
const ORDER = [
    { group: "discussions", title: "Discussions", icon: "messages" },
    { group: "channels", title: "Channels", icon: "hash" },
    { group: "direct", title: "Direct messages", icon: "people" }
] as const;

/** What a group container says it is, falling back to its title for one mirrored before `group` existed. */
export function groupOf(container: Container): string {
    const raw = (container.config as Record<string, unknown> | null) ?? {};
    if (typeof raw.group === "string" && raw.group) {
        return raw.group;
    }
    const title = container.title.toLowerCase();
    return title.startsWith("direct") ? "direct" : title.startsWith("discussion") ? "discussions" : "channels";
}

export interface GroupedRooms {
    /** The group container, so a section header can open it as a place of its own. */
    container: Container;
    rooms: Container[];
}

/**
 * The sections to draw, from the group containers under a server.
 *
 * `only` narrows it to one section, which is what a group container's own view shows: the same rail,
 * with the same rows, holding one of the three.
 *
 * `filter` matches a room's title case-insensitively. An empty section is dropped rather than drawn
 * empty — a heading with nothing under it reads as a room list that failed to load.
 *
 * `flat` is the phone's list: **every room in one, newest first, and no sections at all**. The three
 * headings are a way of navigating a column that stands beside the conversation all day — you learn
 * where Direct messages is and go there. A phone shows the list only while choosing from it, and the
 * answer is nearly always the conversation that just moved; splitting by kind puts that answer in one
 * of three places depending on who sent it, and keeps two headings and their rooms between the top of
 * the screen and a direct message. Which section a room is in is still drawn — that is what its
 * `RoomFace` says — it just stops deciding where the room sits.
 */
export function sectionsOf(
    groups: GroupedRooms[],
    options: { filter?: string; only?: string; flat?: boolean } = {}
): Section[] {
    const needle = (options.filter ?? "").trim().toLowerCase();
    const sections: Section[] = [];

    if (options.flat) {
        const rooms = groups
            .filter((entry) => !options.only || groupOf(entry.container) === options.only)
            .flatMap((entry) => entry.rooms)
            .filter((room) => !needle || room.title.toLowerCase().includes(needle))
            .map((container) => ({ container, info: readRoom(container) }))
            .sort(byActivity);
        return rooms.length > 0 ? [{ group: FLAT, title: "", icon: "", rooms }] : [];
    }

    for (const { group, title, icon } of ORDER) {
        if (options.only && options.only !== group) {
            continue;
        }
        const rooms = groups
            .filter((entry) => groupOf(entry.container) === group)
            .flatMap((entry) => entry.rooms)
            .filter((room) => !needle || room.title.toLowerCase().includes(needle))
            .map((container) => ({ container, info: readRoom(container) }))
            .sort(byActivity);
        if (rooms.length > 0) {
            sections.push({ group, title, icon, rooms });
        }
    }
    return sections;
}

/**
 * The room where something was said most recently first — RocketChat's own default order.
 *
 * It was alphabetical, on the argument that rows moving under the reader is worse than having to look
 * for them. In use the opposite held: the conversation somebody wants is overwhelmingly the one that
 * just moved, and in a list of forty that is a scroll, every time. The mirror keeps `lastAt` on each
 * room (from the listing, and from the socket as messages arrive), so this costs nothing to compute.
 *
 * ISO strings compare as times. A room the mirror has no time for goes to the bottom, and ties —
 * two rooms nobody has spoken in — fall back to the name so the order is at least stable.
 */
export function byActivity(left: RoomRow, right: RoomRow): number {
    if (left.info.lastAt !== right.info.lastAt) {
        return left.info.lastAt < right.info.lastAt ? 1 : -1;
    }
    return left.container.title.localeCompare(right.container.title, undefined, { sensitivity: "base" });
}

/**
 * The rail's sections cut down to the first `count` rooms, in the order they are drawn.
 *
 * A server can be in thousands of rooms, and the rail used to put every one of them in the DOM. The
 * window runs across sections because the reader scrolls across them; a folded section draws no rows
 * and so spends none of it, and a section cut to nothing keeps its heading only if it has rows drawn
 * — a heading with the window already spent above it would be a heading over nothing.
 */
export function windowOf(sections: readonly Section[], count: number, folded: (group: string) => boolean): Section[] {
    const out: Section[] = [];
    let left = count;
    for (const section of sections) {
        if (folded(section.group)) {
            out.push(section);
            continue;
        }
        if (left <= 0) {
            break;
        }
        out.push(section.rooms.length <= left ? section : { ...section, rooms: section.rooms.slice(0, left) });
        left -= section.rooms.length;
    }
    return out;
}

/** Where a room is in the drawn order — the count a window has to reach to include it. -1 when absent. */
export function drawnIndexOf(sections: readonly Section[], roomId: string, folded: (group: string) => boolean): number {
    let at = 0;
    for (const section of sections) {
        if (folded(section.group)) {
            continue;
        }
        const index = section.rooms.findIndex((room) => room.container.id === roomId);
        if (index !== -1) {
            return at + index;
        }
        at += section.rooms.length;
    }
    return -1;
}

/** Everything unread across a set of sections, for the badge on a collapsed section header. */
export function unreadIn(section: Section): number {
    return section.rooms.reduce((total, room) => total + room.info.unread, 0);
}

/**
 * A channel name RocketChat will accept, from whatever somebody typed.
 *
 * RocketChat validates a room's name against `UTF8_Channel_Names_Validation`, which is
 * `[0-9a-zA-Z-_.]+` out of the box — so "release planning" is refused, and refused *after* the dialog
 * has closed, by a server error nobody can act on. Spaces become hyphens because that is what the
 * person meant and what every other client does with them; anything else outside the set is dropped.
 *
 * Shown back **while they type**, rather than applied silently on submit: the name is the one part of
 * a channel that cannot be changed without everybody noticing, and a client that quietly renames it
 * has made that decision for them.
 *
 * A server with the setting widened accepts more than this. That costs a name with an umlaut in it,
 * which is a smaller price than a dialog that offers names half the servers in the world refuse.
 */
export function roomName(raw: string): string {
    return raw
        .trim()
        .replace(/\s+/g, "-")
        .replace(/[^0-9a-zA-Z\-_.]/g, "")
        .replace(/-{2,}/g, "-")
        .replace(/^[-.]+|[-.]+$/g, "");
}
