import type { Container } from "@note/protocol";
import type { ContainerApi } from "./context.js";

/**
 * Every child of a container, in tree order, however many pages that takes.
 *
 * {@link ContainerApi.children} is a cursor API because a level can be enormous, and a caller that
 * wants all of it has to say so in a loop. Nearly every caller in this repo wanted all of it and did
 * not write the loop — a shelf stopped at five hundred sources, a mailbox at two hundred
 * conversations, a wiki site at five hundred pages, and each of them was a plausible-looking number
 * that nothing on the screen mentioned. A listing that stops is not a shorter listing; it is a wrong
 * one that cannot be told apart from a right one.
 *
 * So the loop lives here once. Reach for this whenever the answer has to be complete to be correct —
 * a `toText` projection, a list somebody searches, anything counted — and reach for `children`
 * directly only when a bound is the *point*: the first twenty of something, a peek at whether a level
 * has anything in it at all.
 *
 * It asks for the largest page the platform allows, because what a listing costs is round trips.
 */
export async function everyChild(containers: ContainerApi, containerId: string): Promise<Container[]> {
    const items: Container[] = [];
    let after: string | undefined;
    do {
        const page = await containers.children(containerId, { limit: 500, ...(after ? { after } : {}) });
        items.push(...page.items);
        after = page.nextCursor ?? undefined;
    } while (after);
    return items;
}
