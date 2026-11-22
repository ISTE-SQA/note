import { formatDay, readEvent, startsAt } from "./model.js";
import type { ContainerContext, RevealTarget } from "@note/plugin-api";

/**
 * Showing an entry somebody asked for from anywhere: `Ctrl+F`, the palette, an embedded chip, a
 * reference in a document (ADR 0059, ADR 0028).
 *
 * A calendar is the one type here whose search needs no provider of its own: its entries **are**
 * containers, so the platform's index already answers "what beneath you matches" better than
 * anything this plugin could write. What it cannot do is the second half — an appointment opened in a
 * tab of its own is a date with no week around it.
 *
 * So this is `reveal` and nothing else: the calendar **goes to the day**, the entry that matched is
 * flashed where it sits, and its card opens beside it — the same card a click on the chip opens, so
 * arriving from a search and arriving from the week end in the same place. That last part is what
 * makes a result *answer* the question rather than merely point at where the answer is kept.
 *
 * **And the manifest declares `openCapture`, which is what lets this be reached at all from
 * outside** (ADR 0028). This file used to name that flag as the thing preventing the same failure
 * "one level up" — in chat and in mail — without noticing that a calendar is the same shape: without
 * it, `reveal` only ever ran for a `Ctrl+F` inside the calendar, and every hit from the palette went
 * on opening the appointment alone.
 */

/** The calendar view mounted for one context, so `reveal` can reach the chips it drew. */
export interface RevealableCalendar {
    /**
     * Brings the entry's chip into view, marks it, and opens its card — once the grid has re-rendered
     * for the new day.
     *
     * Nothing is returned. The chip may not be there at all (an entry outside the window the current
     * scale draws, a rendering with no grid — an embedded agenda), and the day has moved either way,
     * which is most of the answer; a `false` here would send the shell off to open the appointment in
     * a tab on top of the calendar that is already showing it.
     */
    show(containerId: string): void;
}

const calendars = new WeakMap<ContainerContext, RevealableCalendar>();

/**
 * Makes a view's calendar findable from its context; the returned function forgets it again — unless
 * another has taken its place since.
 */
export function registerCalendar(ctx: ContainerContext, calendar: RevealableCalendar): () => void {
    calendars.set(ctx, calendar);
    return () => {
        if (calendars.get(ctx) === calendar) {
            calendars.delete(ctx);
        }
    };
}

/**
 * The entry a target is about, which is not always the container it names.
 *
 * A hit on the **notes** under an appointment (ADR 0021 — the prose of a record is a document under
 * it) names the document, and the thing to go to is the appointment it hangs off. The ancestry the
 * server populates on every hit is walked from the inside out, so the nearest event wins.
 */
export function entryOf(
    hit: Pick<RevealTarget, "containerId" | "type" | "path">,
    eventType: string
): string | undefined {
    const chain = [...(hit.path ?? []), { id: hit.containerId, type: hit.type }];
    for (let index = chain.length - 1; index >= 0; index -= 1) {
        if (chain[index]!.type === eventType) {
            return chain[index]!.id;
        }
    }
    return undefined;
}

/**
 * Moves the calendar to the day an entry is on, and shows it there.
 *
 * `false` when the hit is not an entry in this calendar at all — a hit on the calendar container
 * itself, or one whose locator belongs to some other type — and the shell opens it in a tab, which is
 * what happened before any of this existed.
 */
export async function revealEntry(
    ctx: ContainerContext,
    hit: RevealTarget,
    types: { event: string },
    anchor: { day: { value: string } }
): Promise<boolean> {
    const entryId = entryOf(hit, types.event);
    if (!entryId) {
        return false;
    }
    // One request, and only on a click. The hit carries a title and a path but never an event's
    // fields — the index has no idea what a start date is — so the day has to be read from the
    // container. Fetching it for every row of a result list to avoid one fetch here would be the
    // wrong trade by a factor of the page size.
    const entry = await ctx.containers.get(entryId).catch(() => undefined);
    if (!entry) {
        return false;
    }
    anchor.day.value = formatDay(startsAt(readEvent(entry.config)));
    // After the anchor: the grid draws the new day on the next tick, and a chip that does not exist
    // yet cannot be scrolled to. The flash resolves itself when it has rendered.
    calendars.get(ctx)?.show(entryId);
    return true;
}
