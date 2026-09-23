import { everyChild, type ContainerApi } from "@note/plugin-api";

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
export function readPeople(
    containers: ContainerApi,
    folderId: string,
    options: { onUpdate?: () => void } = {}
): Promise<Map<string, Person>> {
    /*
     * **One walk for everyone asking at once.** The rail and the conversation both read the folder
     * when a server opens, and both again when a status moves — two walks of a folder that is the
     * largest listing on a big server, a moment apart. Two asks in the same turn share one walk; see
     * below for why nothing later does.
     */
    // Keyed by whether the asker can take a correction: a walk answered out of the desktop copy must
    // not be handed to a caller that cannot be told when the server disagrees.
    const key = `${folderId}|${options.onUpdate ? "copy" : "server"}`;
    const running = walking.get(key);
    if (running) {
        if (options.onUpdate) {
            running.listeners.add(options.onUpdate);
        }
        return running.people;
    }
    const listeners = new Set<() => void>(options.onUpdate ? [options.onUpdate] : []);
    const people = walkPeople(
        containers,
        folderId,
        listeners.size > 0 ? () => listeners.forEach((each) => each()) : undefined
    );
    walking.set(key, { people, listeners });
    // Shared by whoever asks **in the same turn** and nobody later: a later ask may be somebody who
    // was just told something changed, and a walk that started before that change cannot answer it.
    setTimeout(() => walking.get(key)?.people === people && walking.delete(key), 0);
    return people;
}

const walking = new Map<string, { people: Promise<Map<string, Person>>; listeners: Set<() => void> }>();

async function walkPeople(
    containers: ContainerApi,
    folderId: string,
    onUpdate: (() => void) | undefined
): Promise<Map<string, Person>> {
    const options = onUpdate ? { onUpdate } : {};
    const found = new Map<string, Person>();
    for (const person of await everyChild(containers, folderId, options)) {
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
    return found;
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
