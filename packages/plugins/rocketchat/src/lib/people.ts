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
