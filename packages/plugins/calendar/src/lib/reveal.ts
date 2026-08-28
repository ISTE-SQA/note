import { formatDay, readEvent, startsAt } from "./model.js";
import type { ContainerContext, RevealTarget } from "@note/plugin-api";

/**
 * Showing an entry somebody asked for from anywhere: `Ctrl+F`, the palette, an embedded chip, a
 * reference in a document (ADR 0059, ADR 0087).
 *
 * A calendar is the one type here whose search needs no provider of its own: its entries **are**
 * containers, so the platform's index already answers "what beneath you matches" better than
 * anything this plugin could write. What it cannot do is the second half — an appointment opened in a
 * tab of its own is a date with no week around it.
 *
 * So this is `reveal` and nothing else: the calendar **goes to the day**, and the entry that matched
 * is flashed where it sits.
 *
 * **And the manifest declares `openCapture`, which is what lets this be reached at all from
 * outside** (ADR 0060). This file used to name that flag as the thing preventing the same failure
 * "one level up" — in chat and in mail — without noticing that a calendar is the same shape: without
 * it, `reveal` only ever ran for a `Ctrl+F` inside the calendar, and every hit from the palette went
 * on opening the appointment alone.
 */

/** The calendar view mounted for one context, so `reveal` can reach the chips it drew. */
export interface RevealableCalendar {
    /**
     * Brings the entry's chip into view and marks it, once the grid has re-rendered for the new day.
     *
     * `false` when there is no chip for it — an entry outside the window the current scale draws, or
     * a rendering with no grid at all (an embedded agenda). The day has still moved by then, which is
     * most of the answer, so the caller treats it as a success.
     */
    flash(containerId: string): boolean;
}

const calendars = new WeakMap<ContainerContext, RevealableCalendar>();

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
 * A hit on the **notes** under an appointment (ADR 0024 — the prose of a record is a document under
 * it) names the document, and the thing to go to is the appointment it hangs off. The ancestry the
 * server populates on every hit is walked from the inside out, so the nearest event wins.
 */
export function entryOf(hit: Pick<RevealTarget, "containerId" | "type" | "path">, eventType: string): string | undefined {
    const chain = [...(hit.path ?? []), { id: hit.containerId, type: hit.type }];
    for (let index = chain.length - 1; index >= 0; index -= 1) {
        if (chain[index]!.type === eventType) {
            return chain[index]!.id;
        }
    }
    return undefined;
}

/**
 * Moves the calendar to the day an entry is on, and flashes it.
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
    calendars.get(ctx)?.flash(entryId);
    return true;
}
