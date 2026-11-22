import { everyChild, type ContainerApi } from "@note/plugin-api";
import type { Container } from "@note/protocol";

/** Somebody on the server, as the transcript needs them: their container, their dot, their name. */
export interface Person {
    containerId: string;
    status: string;
    name: string;
}

/**
 * The server's people folder read into `handle → person` — the faces' dots, the cards, and the names a
 * mention is drawn with. Every page, because somebody past the first one is still somebody.
 */
export function readPeople(containers: ContainerApi, folderId: string): Promise<Map<string, Person>> {
    /*
     * **One walk for everyone asking at once.** The rail and the conversation both read the folder
     * when a server opens, and both again when a status moves — two walks of a folder that is the
     * largest listing on a big server, a moment apart. Two asks in the same turn share one walk; a
     * later ask may be somebody who was just told something changed, and a walk that started before
     * that change cannot answer it.
     */
    const running = walking.get(folderId);
    if (running) {
        return running;
    }
    const people = walkPeople(containers, folderId);
    walking.set(folderId, people);
    setTimeout(() => walking.get(folderId) === people && walking.delete(folderId), 0);
    return people;
}

const walking = new Map<string, Promise<Map<string, Person>>>();

async function walkPeople(containers: ContainerApi, folderId: string): Promise<Map<string, Person>> {
    const found = new Map<string, Person>();
    for (const person of await everyChild(containers, folderId)) {
        const config = (person.config as Record<string, unknown> | null) ?? {};
        const username = typeof config.username === "string" ? config.username : "";
        if (username) {
            found.set(username, {
                containerId: person.id,
                status: typeof config.status === "string" ? config.status : "offline",
                name: typeof config.name === "string" ? config.name : person.title
            });
        }
    }
    known.set(folderId, found);
    return found;
}

/**
 * **What was last read of each folder**, to draw with while it is read again.
 *
 * The rail keeps one conversation on screen and replaces it on every click, and each new one used to
 * start with no people at all: fifty faces without a dot, then — two listings and a walk later — the
 * whole transcript drawn a second time to add them. The folder does not change because a different
 * room was picked, so the last answer is the right first answer, and the read that follows it only
 * redraws anything if a status actually moved ({@link samePeople}).
 */
const known = new Map<string, Map<string, Person>>();

/** The people last read of a folder, to draw with while it is read again. */
export function knownPeople(folderId: string): Map<string, Person> | undefined {
    return known.get(folderId);
}

/** Whether two readings of a folder would draw the same dots and names. */
export function samePeople(left: ReadonlyMap<string, Person>, right: ReadonlyMap<string, Person>): boolean {
    if (left.size !== right.size) {
        return false;
    }
    for (const [handle, person] of left) {
        const other = right.get(handle);
        if (
            !other ||
            other.containerId !== person.containerId ||
            other.status !== person.status ||
            other.name !== person.name
        ) {
            return false;
        }
    }
    return true;
}

/**
 * The rest of what a conversation reads off its server — where the people folder is, and the rooms
 * beside this one — last time it was read, for the same reason as {@link knownPeople}. Keyed by what
 * was asked as well as by server, because a discussion reads every section and a room reads one.
 */
export interface ServerParts {
    peopleFolder: string;
    siblings: Container[];
}

const parts = new Map<string, ServerParts>();

/** The parts of a server last read for this kind of conversation, if they have been. */
export function knownParts(serverId: string, everySection: boolean): ServerParts | undefined {
    return parts.get(`${serverId}:${everySection}`);
}

/** Keeps what was just read of a server, for {@link knownParts}. */
export function rememberParts(serverId: string, everySection: boolean, value: ServerParts): void {
    parts.set(`${serverId}:${everySection}`, value);
}

/**
 * The people a picker offers for what has been typed, capped.
 *
 * The folder is read whole — somebody past the first page of it has to be findable — but drawing a
 * row per person on a server of thousands is a dialog that takes seconds to open and a list nobody
 * scrolls. The first {@link PICK_CAP} matches are drawn and the rest are counted, which is what the
 * "keep typing" line under the list says.
 *
 * A person already chosen is drawn wherever they fall, past the cap or not, so a tick is never hidden
 * by it — and in place rather than lifted to the top, because a row that jumps away from the pointer
 * the moment it is clicked is a row that cannot be clicked twice.
 */
export const PICK_CAP = 50;

export interface Pickable {
    username: string;
    name: string;
}

/**
 * The people that match `filter`, at most `cap` of them plus everybody already chosen, and how many
 * matched in all — see {@link PICK_CAP}.
 */
export function matchPeople<T extends Pickable>(
    people: readonly T[],
    filter: string,
    chosen: ReadonlySet<string>,
    cap = PICK_CAP
): { rows: T[]; total: number } {
    const needle = filter.trim().toLowerCase();
    const matches = people.filter(
        (person) =>
            !needle || person.username.toLowerCase().includes(needle) || person.name.toLowerCase().includes(needle)
    );
    return {
        rows: matches.filter((person, index) => index < cap || chosen.has(person.username)),
        total: matches.length
    };
}
