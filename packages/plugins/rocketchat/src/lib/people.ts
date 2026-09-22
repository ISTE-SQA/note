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
export async function readPeople(
    containers: ContainerApi,
    folderId: string,
    options: { onUpdate?: () => void } = {}
): Promise<Map<string, Person>> {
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
