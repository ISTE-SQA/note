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
 *
 * `onUpdate` is {@link ContainerApi.children}'s, passed down to every page (ADR 0173): a whole walk
 * out of the desktop copy, with a call back when the server disagrees about any page of it. It says
 * only *that* something changed — the page it would carry is one page of several, and what the caller
 * wanted was all of them — so what to do with one is to walk again. It can fire more than once for a
 * level of several pages; debounce it, as every caller of it here already debounces the change nudge.
 */
export async function everyChild(
    containers: ContainerApi,
    containerId: string,
    options: { onUpdate?: () => void; type?: string } = {}
): Promise<Container[]> {
    const items: Container[] = [];
    let after: string | undefined;
    do {
        const page = await containers.children(containerId, {
            limit: 500,
            ...(after ? { after } : {}),
            ...(options.type ? { type: options.type } : {}),
            ...(options.onUpdate ? { onUpdate: options.onUpdate } : {})
        });
        // A server older than `type` answers every child, so the filter is applied here as well.
        items.push(...(options.type ? page.items.filter((item) => item.type === options.type) : page.items));
        after = page.nextCursor ?? undefined;
    } while (after);
    return items;
}

/**
 * One container, when "you may not read that" is an ordinary answer rather than a fault.
 *
 * {@link ContainerApi.get} is the right call when the id came from somewhere that has already
 * established the caller may read it — a child listing, a search hit. It is the wrong one for
 * everything a plugin resolves *speculatively*: the room a message is in, the thread a link points
 * at, the document a quote came from. Since sharing (ADR 0116) any of those can belong to somebody
 * who shared the row and not what is around it, and the platform answers "not yours" and "not there"
 * identically, with a **404** — on purpose, because telling them apart tells whoever is guessing ids
 * which guesses were real.
 *
 * A `get(...).catch(() => undefined)` therefore reads correctly and still paints a red line in the
 * browser console for something that is working exactly as designed. This asks {@link
 * ContainerApi.many} instead, which answers **200 with the unreadable ids left out** (ADR 0059) — the
 * same information through a door that is not an exception.
 *
 * **Only a refusal is an absence.** A timeout, a dropped connection or a 500 is *no answer*, and it is
 * rethrown: this used to turn every failure into `undefined`, and callers then drew a confident "not
 * found" — a quote captioned as coming from another room, a conversation with no server above it —
 * for a container that exists and simply could not be asked about right now. A 404 or 403 from an
 * implementation that answers with a status instead of leaving the id out is still an absence.
 */
export async function maybeContainer(containers: ContainerApi, containerId: string): Promise<Container | undefined> {
    try {
        return (await containers.many([containerId])).get(containerId);
    } catch (error) {
        if (isRefusal(error)) {
            return undefined;
        }
        throw error;
    }
}

/** A "not there" or "not yours" answer, however the implementation carried its status. */
function isRefusal(error: unknown): boolean {
    const status = typeof error === "object" && error !== null ? (error as { status?: unknown }).status : undefined;
    return status === 404 || status === 403;
}
