import { periodType } from "./periods.js";
import { batchLoader } from "@note/ui/lib/batch";
import type { HitLocation, HitRowContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";

/**
 * The entries behind a page of search hits, fetched together (ADR 0059).
 *
 * A hit carries a title, a path and a snippet, and an appointment's whole point is the one thing that
 * is in none of them: **when it is**. The index has no idea what a start date is — the server writes
 * an event's title into `search_document` and nothing else — so the row has to read the container.
 * One `get` per row is twenty round trips to put one list up; `batchLoader` collects a tick's worth
 * and asks once.
 *
 * `reveal` in this plugin makes the opposite trade for the same fact, and both are right: it fetches
 * one container on one click, because a list of twenty rows must not fetch twenty to decide where a
 * click *would* go. Here the twenty are what is on screen.
 *
 * One loader per panel, keyed by the context the shell built for that view, so the loader and
 * everything it remembers go when the view does.
 */
const loaders = new WeakMap<HitRowContext, (id: string) => Promise<Container | undefined>>();

/** One batching loader per hit-row context, so a page of rows asks for its containers in one request. */
export function containerLoader(ctx: HitRowContext): (id: string) => Promise<Container | undefined> {
    let load = loaders.get(ctx);
    if (!load) {
        load = batchLoader<Container>((ids) => ctx.containers.many(ids));
        loaders.set(ctx, load);
    }
    return load;
}

/**
 * Which calendar an entry is in, out of the location the shell worked out for the row (ADR 0059).
 *
 * **The calendar, and not the year and the month between it and the entry.** A calendar accumulates
 * for ever and its entries are its children, so this plugin files them under folders it makes itself
 * (`periods.ts`) — which is a fix for the *sidebar*, and is nobody's answer to where an appointment
 * is. Nobody says "it is in August, in 2026, in my work calendar"; the month is on the row already,
 * spelled out, as the date.
 *
 * That leaves the same two-line rule everything else follows: "Work calendar" in the palette, and
 * nothing at all in the calendar's own panel, where the shell has already cut the searched container
 * off the front and there is nothing left.
 *
 * It also removes the leading ellipsis those folders caused. `Home / Work calendar / 2026 / August`
 * is four levels for a calendar sitting at the top of somebody's tree, so the generic breadcrumb
 * trimmed the front and drew `… / Work calendar / 2026 / August` — dots standing for a "Home" that
 * was one level up, over two folders the reader never made.
 */
export function calendarOfHit(location: HitLocation): string {
    return location.entries
        .filter((entry) => entry.type !== periodType)
        .map((entry) => entry.title)
        .join(" / ");
}
