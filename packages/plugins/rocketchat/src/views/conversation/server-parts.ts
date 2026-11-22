/**
 * What a conversation needs from the **server** above it (§7.7): who the people are, and the rooms
 * either side of this one in the tree — read in one walk, seeded from the last reading, and read again
 * when a status moves. And, from the people, who `@` offers in the box.
 *
 * A module of its own because none of it is the room's: it is the server's folders, read for the dots,
 * the cards, the mentions and the discussions panel.
 */
import type { Mentionable } from "@note/editor-document";
import { everyChild, type ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { ref, shallowRef, type ComputedRef, type Ref, type ShallowRef } from "vue";
import { readRoom, type RoomInfo } from "../../lib/config";
import { knownParts, knownPeople, readPeople, rememberParts, samePeople, type Person } from "../../lib/people";
import type { Stored } from "../../lib/window";

/** The people and the sibling rooms, and the timer that coalesces a burst of status changes. */
interface PartsState {
    ctx: ContainerContext;
    info: ComputedRef<RoomInfo | undefined>;
    /**
     * Who these people *are*, by handle: the person containers the mirror keeps under the server (§7.7).
     *
     * Loaded once per room rather than per message, and used for two things a username alone cannot do —
     * the status dot beside a face, and the profile a click on that face opens. A room whose server has
     * no people folder yet simply has neither, which is what the mirror's first pass looks like.
     */
    people: ShallowRef<Map<string, Person>>;
    /**
     * The other rooms on this server that this view needs to know about: the ones hanging off this one,
     * and — when *this* is a discussion — the one it hangs off.
     *
     * One list rather than two, because both are answered by the same question about the same containers
     * ("which room has this upstream id"), and because which sections have to be read depends on which of
     * the two is being asked. See `loadServerParts`.
     */
    siblings: ShallowRef<Container[]>;
    /**
     * The server's people folder, once `loadServerParts` has found it — so a status moving in it redraws
     * the dots in this conversation. The rail beside it always listened for that and this did not, so a
     * person going offline showed in the room list and stayed green in the open room.
     */
    peopleFolder: Ref<string>;
    /** A burst of status changes — a pass refreshing everybody — is one re-read of the people. */
    peopleSoon: ReturnType<typeof setTimeout> | undefined;
}

/** What {@link useServerParts} hands the view. */
interface ServerPartsView {
    people: ShallowRef<Map<string, Person>>;
    siblings: ShallowRef<Container[]>;
    peopleFolder: Ref<string>;
    loadServerParts(owner: Container | undefined): Promise<void>;
    seedServerParts(owner: Container | undefined, container: Container): void;
    peopleChanged(): void;
}

/**
 * The two things this conversation needs from the **server** above it, for the room `info` describes.
 * Call during setup: the coalescing timer is cleared when the view is disposed.
 */
export function useServerParts(ctx: ContainerContext, info: ComputedRef<RoomInfo | undefined>): ServerPartsView {
    const state: PartsState = {
        ctx,
        info,
        people: shallowRef(new Map<string, Person>()),
        siblings: shallowRef<Container[]>([]),
        peopleFolder: ref(""),
        peopleSoon: undefined
    };
    ctx.onDispose(() => clearTimeout(state.peopleSoon));
    return {
        people: state.people,
        siblings: state.siblings,
        peopleFolder: state.peopleFolder,
        loadServerParts: (owner) => loadServerParts(state, owner),
        seedServerParts: (owner, container) => seedServerParts(state, owner, container),
        peopleChanged: () => peopleChanged(state)
    };
}

/**
 * The two things this conversation needs from the **server** above it: who the people are, and the
 * rooms either side of this one in the tree.
 *
 * One walk for both, because both are sections of the same server and the listing that finds one
 * finds the other. Neither is worth failing a conversation for — a face without a status dot is the
 * same face, and a panel that lists threads and no discussions is still a panel — so this swallows
 * what it cannot read and leaves both empty.
 *
 * **How many sections it reads depends on what is being asked.** A discussion hanging off this room
 * is in the Discussions section by construction, so an ordinary room costs one listing. A room that
 * *is* a discussion also needs the room it hangs off, and that one can be in any of the three — so
 * there, and only there, all of them are read.
 */
async function loadServerParts(state: PartsState, owner: Container | undefined): Promise<void> {
    const { ctx, info, people, siblings, peopleFolder } = state;
    if (!owner) {
        people.value = new Map();
        siblings.value = [];
        return;
    }
    try {
        const sections = await ctx.containers.children(owner.id, { limit: 20 });
        const folder = sections.items.find((entry) => entry.type === "rocketchat-people");
        const groups = sections.items.filter((entry) => entry.type === "rocketchat-group");
        const isDiscussion = Boolean(info.value?.parentRoomId);
        const wanted = isDiscussion
            ? groups
            : // The mirror makes a section the first time a room needs it, so a server with no
              // discussions in it has no Discussions folder — which is "none", not a failure.
              groups.filter(
                  (entry) => ((entry.config as Record<string, unknown> | null)?.group ?? "") === "discussions"
              );

        // Every page of each, not the first: a room past it had no discussions and no way up, and a
        // person past it had no status dot and no card.
        const pages = await Promise.all(wanted.map((section) => everyChild(ctx.containers, section.id)));
        siblings.value = pages.flat().filter((entry) => entry.type === "rocketchat-channel");

        peopleFolder.value = folder?.id ?? "";
        rememberParts(owner.id, isDiscussion, { peopleFolder: peopleFolder.value, siblings: siblings.value });
        await loadPeople(state);
    } catch {
        // A face without a dot is the same face. Nothing here is worth failing a conversation for.
        people.value = new Map();
        siblings.value = [];
    }
}

async function loadPeople(state: PartsState): Promise<void> {
    const { ctx, people, peopleFolder } = state;
    const folderId = peopleFolder.value;
    if (!folderId) {
        people.value = new Map();
        return;
    }
    try {
        const found = await readPeople(ctx.containers, folderId);
        // The same answer is not a change: replacing the map redraws every message in the window.
        if (peopleFolder.value === folderId && !samePeople(people.value, found)) {
            people.value = found;
        }
    } catch {
        // A face without a dot is the same face.
    }
}

/**
 * The people and the rooms beside this one as they were last read on this server, so the first drawing
 * of the transcript already has its dots and its header; `loadServerParts` reads them again behind it.
 * Only for a conversation that has none yet — a reload of this one already has the fresher answer.
 */
function seedServerParts(state: PartsState, owner: Container | undefined, container: Container): void {
    const { people, siblings, peopleFolder } = state;
    if (!owner || peopleFolder.value) {
        return;
    }
    const known = knownParts(owner.id, Boolean(readRoom(container).parentRoomId));
    if (!known) {
        return;
    }
    siblings.value = known.siblings;
    peopleFolder.value = known.peopleFolder;
    people.value = knownPeople(known.peopleFolder) ?? people.value;
}

function peopleChanged(state: PartsState): void {
    clearTimeout(state.peopleSoon);
    state.peopleSoon = setTimeout(() => void loadPeople(state), 250);
}

/**
 * Who `@` offers in the box: the people who spoke in `messages`, the last to speak first, then
 * everybody else in the server's people folder by name. Never this account (`self`) — RocketChat
 * offers nobody themselves. `kind` is the room's (`d` for a direct message).
 */
export function offeredMentions(
    messages: readonly Stored[],
    people: ReadonlyMap<string, Person>,
    kind: string | undefined,
    self: string
): Mentionable[] {
    const offered: Mentionable[] = [];
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const { username, authorName } = messages[index]!.info;
        if (username) {
            offered.push({ username, name: people.get(username)?.name || authorName });
        }
    }
    const everybody = [...people]
        .map(([username, person]) => ({ username, name: person.name }))
        .sort((left, right) =>
            (left.name || left.username).localeCompare(right.name || right.username, undefined, { sensitivity: "base" })
        );
    // RocketChat's two words for the room itself, last — they notify everybody, so they are never the
    // first thing a stray Enter takes. Not in a direct message, where there is nobody else to reach.
    const room: Mentionable[] =
        kind === "d"
            ? []
            : [
                  { username: "here", name: "Everybody here who is online" },
                  { username: "all", name: "Everybody in this room" }
              ];
    // `matchMentions` keeps the first of each, so a speaker stays where speaking put them.
    return [...offered, ...everybody, ...room].filter((person) => person.username !== self);
}
