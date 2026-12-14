import { configOf, type Container } from "@note/protocol";
import { groupOf, type ChatRoom, type RoomGroup } from "../source.js";
import { datesMoved, same, textAt, type MirrorIo } from "./platform.js";

/**
 * The rooms of a RocketChat server as containers: the three sections RocketChat's sidebar groups them
 * into, a room's row created or brought in line with the listing, and a room read back out of its row —
 * and so also which rooms an upstream search asks (ADR 0062), which is a question about the same rows.
 *
 * A module of its own because it is the shape of the tree under a server; nothing in it is about the
 * messages inside a room.
 */

/** What a section container is: one of RocketChat's three sidebar groups, and its title. */
const SECTIONS: Record<RoomGroup, { title: string; icon: string }> = {
    discussions: { title: "Discussions", icon: "messages-square" },
    channels: { title: "Channels", icon: "hash" },
    direct: { title: "Direct messages", icon: "users" }
};

/** `#` public, a lock for private, a person for a direct message, a speech bubble for a discussion. */
function iconOf(room: ChatRoom): string {
    if (room.parentRoomId) {
        return "message-square-text";
    }
    return room.kind === "c" ? "hash" : room.kind === "p" ? "lock" : "user";
}

/**
 * The upstream room a mirrored container stands for, read back out of its own config.
 *
 * Needed because history is fetched for rooms the listing pass is not currently looking at: somebody
 * scrolling upwards asks for one room's past, and re-listing the account to find out what kind of room
 * it is would be a request to learn what the container already says.
 */
export function roomOf(container: Container): ChatRoom {
    const config = configOf(container);
    return {
        id: textAt(container, "channelId") ?? "",
        name: container.title,
        kind: textAt(container, "kind") ?? "c",
        parentRoomId: textAt(container, "parentRoomId"),
        topic: textAt(container, "topic") ?? "",
        unread: typeof config.unread === "number" ? config.unread : 0,
        // Mirrored since the rail began sorting by it. It changes once per message, which is also
        // when the room gains a child and its unread count moves, so the revision it costs arrives
        // alongside two the room was already paying for.
        lastAt: textAt(container, "lastAt"),
        // Read back off the container rather than out of `config`: the room's creation date is one of
        // the platform's own columns now (ADR 0184), and a second copy in the configuration would be
        // a second answer to keep in step.
        createdAt: container.sourceCreatedAt ?? undefined
    };
}

/**
 * How many rooms one upstream search asks (ADR 0062).
 *
 * RocketChat's message search is **per room** — `chat.search` takes a `roomId`, and there is no
 * endpoint that spans the rooms an account is in — so searching "the server" is a request per room,
 * and an account in ninety rooms would mean ninety requests every time somebody stops typing.
 *
 * Twelve rather than a smaller number because of what the bound costs when it bites: a person who
 * searches their whole chat and is not shown the one channel the words are actually in reads that as
 * "the search is broken", not as "the search was bounded". Twelve covers an ordinary account outright
 * and, run a few at a time, costs about as long as one request.
 */
export const maxSearchRooms = 12;

/**
 * Which of the owner's rooms an upstream search or mirror called on a container may reach: every room
 * the account is in for a **server**, a **section**'s own group, a **room** itself.
 *
 * Both doors act with the owner's credential, and the platform has checked the caller's permission on
 * this container and nothing else. A message, a draft or a person used to search the owner's twelve
 * most recent rooms — direct messages included — from one shared room, and a mirror then filed what
 * it found there (security review 2026-12-14, H3). So any other type is refused, as mail's
 * `accountFor` refuses anything but an account.
 */
export interface RoomScope {
    /** The one room, by upstream id. */
    roomId?: string;
    /** The one section. */
    group?: RoomGroup;
}

/** {@link RoomScope} of a container; throws for a type that is not a server, a section or a room. */
export function scopeOf(container: Container): RoomScope {
    if (container.type === "rocketchat-server") {
        return {};
    }
    if (container.type === "rocketchat-group") {
        const group = textAt(container, "group");
        if (!group) {
            throw new Error("That section has no group");
        }
        return { group: group as RoomGroup };
    }
    if (container.type === "rocketchat-channel") {
        const roomId = roomOf(container).id;
        if (!roomId) {
            throw new Error("That room has no upstream id");
        }
        return { roomId };
    }
    throw new Error("The chat server can only be searched from the account, a section or a room");
}

/** Whether a room, by its upstream id and sidebar group, lies within `scope`. */
export function inScope(scope: RoomScope, roomId: string, group: RoomGroup | undefined): boolean {
    if (scope.roomId !== undefined) {
        return scope.roomId === roomId;
    }
    return scope.group === undefined || scope.group === group;
}

/**
 * Which rooms one upstream search asks, most recently spoken in first.
 *
 * The container decides the field: a **room** is itself and nothing else; a **section** is the rooms
 * in it, so `Ctrl+F` in Direct messages searches the people and not the channels; a **server** is
 * everything, narrowed to the ones that are alive. Recency rather than unread or the alphabet,
 * because something said last week was overwhelmingly said in a room somebody is still in the middle
 * of — and the alphabet would mean every search on this account asked the same eight rooms.
 */
export function roomsToSearch(container: Container, containerType: string, rooms: ChatRoom[]): ChatRoom[] {
    const scope = scopeOf({ ...container, type: containerType });
    if (scope.roomId !== undefined) {
        // From the container's own config rather than from the listing: a conversation the account
        // has closed is not in the listing at all, and it is still a room somebody has open in a tab.
        return [roomOf(container)];
    }
    const group = scope.group;
    const wanted = group ? rooms.filter((room) => groupOf(room) === (group as RoomGroup)) : rooms;
    return [...wanted]
        .sort((left, right) => (right.lastAt ?? "").localeCompare(left.lastAt ?? ""))
        .slice(0, maxSearchRooms);
}

/**
 * What is already mirrored under a server: its sections by group, and every room's row by its
 * upstream id — whether under a section or, in a tree mirrored before sections, under the server.
 */
export async function mirroredRooms(
    io: MirrorIo,
    serverId: string
): Promise<{ sections: Map<RoomGroup, Container>; existing: Map<string, Container> }> {
    const sections = new Map<RoomGroup, Container>();
    const existing = new Map<string, Container>();

    // Two levels, because both shapes exist: sections with rooms under them, and — in a tree
    // mirrored before sections did — rooms directly under the server, which are moved below.
    for await (const child of io.client.iterateChildren(serverId)) {
        if (child.type === "rocketchat-group") {
            const group = textAt(child, "group");
            if (group) {
                sections.set(group as RoomGroup, child);
            }
            for await (const room of io.client.iterateChildren(child.id)) {
                const id = textAt(room, "channelId");
                if (id) {
                    existing.set(id, room);
                }
            }
            continue;
        }
        const id = textAt(child, "channelId");
        if (id) {
            existing.set(id, child);
        }
    }
    return { sections, existing };
}

/**
 * A section container, created the first time a room needs it.
 *
 * Lazily, rather than three folders on every server: a personal account with no discussions in it
 * should not have a permanently empty "Discussions" row in the tree, and a section that appears
 * when its first room does is the same rule RocketChat's own sidebar follows.
 */
export async function ensureSection(
    io: MirrorIo,
    serverId: string,
    group: RoomGroup,
    sections: Map<RoomGroup, Container>
): Promise<Container> {
    const existing = sections.get(group);
    if (existing) {
        return existing;
    }
    const created = await io.client.createContainer({
        type: "rocketchat-group",
        parentId: serverId,
        title: SECTIONS[group].title,
        icon: SECTIONS[group].icon,
        config: { group }
    });
    sections.set(group, created);
    return created;
}

/**
 * The container for one room: created, or moved and renamed to match what the server now says.
 *
 * The move is what carries a tree mirrored before sections existed across to the new shape, and it
 * is also what happens when a channel becomes a discussion. Both are the same operation, so
 * neither needs a migration of its own.
 */
export async function ensureRoom(
    io: MirrorIo,
    room: ChatRoom,
    section: Container,
    existing: Container | undefined
): Promise<Container> {
    const config = roomConfig(room);
    const dates = roomDates(room);
    if (!existing) {
        return io.client.createContainer({
            type: "rocketchat-channel",
            parentId: section.id,
            title: room.name,
            icon: iconOf(room),
            config,
            ...dates
        });
    }

    if (existing.parentId !== section.id) {
        await io.client.moveContainer(existing.id, { parentId: section.id });
    }
    // Forward only, as a realtime hint is (`applyHints`). A listing can be older than a message
    // the socket has already delivered, and one whose `rooms.get` failed falls back to the date
    // this account *joined* each room — either way, writing it would pull a room down the rail
    // past rooms that have said nothing since, and it would stay there until it spoke again.
    const heldAt = configOf(existing).lastAt;
    if (typeof heldAt === "string" && room.lastAt && room.lastAt < heldAt) {
        delete (config as { lastAt?: string }).lastAt;
        delete (config as { lastText?: string }).lastText;
        delete (config as { lastBy?: string }).lastBy;
        delete (dates as { sourceUpdatedAt?: string }).sourceUpdatedAt;
    }
    const merged = { ...configOf(existing), ...config };
    const moved = datesMoved(existing, dates);
    if (existing.title !== room.name || existing.icon !== iconOf(room) || !same(configOf(existing), merged) || moved) {
        // `lastSync` lives in the same object and must survive this, which is why the update
        // merges rather than replaces.
        return io.client.updateContainer(existing.id, {
            title: room.name,
            icon: iconOf(room),
            config: merged,
            ...dates
        });
    }
    return existing;
}

/**
 * The container for one upstream room, plus the sections, in one walk of the tree.
 *
 * Both, because the caller needs the second only when the first is missing, and finding out costs
 * the same walk either way.
 */
export async function findRoom(
    io: MirrorIo,
    serverId: string,
    roomId: string
): Promise<{ room?: Container; sections: Map<RoomGroup, Container> }> {
    const { sections, existing } = await mirroredRooms(io, serverId);
    const room = existing.get(roomId);
    return { ...(room && { room }), sections };
}

/** What a room container's config says about the room, from the server's listing. */
function roomConfig(room: ChatRoom) {
    return {
        channelId: room.id,
        kind: room.kind,
        group: groupOf(room),
        ...(room.parentRoomId ? { parentRoomId: room.parentRoomId } : {}),
        ...(room.topic ? { topic: room.topic } : {}),
        unread: room.unread,
        // What the rail sorts by, and — for a direct message — whose face and how many people it
        // draws (`src/lib/rooms.ts`, `RoomFace.vue`). A realtime hint may have written a newer
        // time since this listing was read; the next listing agrees with it.
        ...(room.lastAt ? { lastAt: room.lastAt } : {}),
        // One line of the newest message, for the two-line row a narrow rail draws. Absent rather
        // than empty where the server keeps no last message, so a row can tell "nothing said yet"
        // from "this server does not say".
        ...(room.lastText ? { lastText: room.lastText } : {}),
        ...(room.lastBy ? { lastBy: room.lastBy } : {}),
        ...(room.kind === "d" && room.members?.length ? { members: room.members } : {}),
        ...(room.kind === "d" && room.peer ? { peer: room.peer } : {}),
        ...(room.memberCount ? { memberCount: room.memberCount } : {})
    };
}

/**
 * The room's own dates, on the platform's columns rather than in the configuration (ADR 0184).
 *
 * A room was made when RocketChat says it was made and last changed when somebody last spoke
 * in it — not when a sync pass happened to list it, which is the same instant for every room
 * an account has. `lastAt` stays in `config` as well, because the rail reads it out of a
 * listing it already has and would otherwise need a second field from every row.
 */
function roomDates(room: ChatRoom) {
    return {
        ...(room.createdAt ? { sourceCreatedAt: room.createdAt } : {}),
        ...(room.lastAt ? { sourceUpdatedAt: room.lastAt } : {})
    };
}
