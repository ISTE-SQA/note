import { periodType } from "./periods.js";
import type { HitLocation } from "@note/plugin-api";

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
