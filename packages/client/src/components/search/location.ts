import { capturesOpen } from "@/state/container-types";
import type { HitLocation } from "@note/plugin-api";

/**
 * Where a hit is, said only as far as the reader does not already know it (ADR 0064).
 *
 * The first of a result row's two lines, computed here for all three lists — a container's panel, the
 * palette and the start page — because the shell is the only party that knows both what is being
 * searched and which types capture a subtree, and because a rule restated in five rows is five rules.
 *
 * The whole of it is two subtractions from the ancestry the hit already carries, and the useful
 * property is that both of them can empty it: **a location with nothing left to say is a line that is
 * not drawn**, which is what makes one row read three different ways without any list knowing why.
 */

/**
 * How many ancestors {@link hitLocation.text} keeps.
 *
 * The nearest, not the first: "… / Q3 / Interviews" tells a reader where something is and
 * "Home / Work / …" tells them where everything is. Three fits a 340px panel beside a title.
 */
const KEEP = 3;

/**
 * …but the ellipsis has to earn its place, so a fourth level is drawn rather than hidden.
 *
 * "… / " is a segment wide, and what it buys is the knowledge that there is more above. Spending it
 * to hide **one** level buys nothing and costs the truth: `… / Work calendar / 2026 / August` was a
 * calendar sitting at the top of somebody's tree, with dots standing for the one folder above it that
 * everything is in. The reader's reasonable conclusion — that this thing is buried somewhere — was
 * wrong, and the honest four-segment breadcrumb is no longer than the dishonest one.
 */
const KEEP_RATHER_THAN_ELIDE = KEEP + 1;

/**
 * The location of one hit, relative to the container being searched.
 *
 * `scope` is the searched container's id where there is one — a container's `Ctrl+F` panel — and
 * `undefined` in the palette and the start page, which search everything and stand nowhere.
 */
export function hitLocation(
    hit: { containerId: string; path?: readonly { id: string; title: string; type: string }[] },
    scope?: string,
    /**
     * Whether the **type itself** answered this scope (`answeredHere`, ADR 0113).
     *
     * Such a section is places inside what the reader is looking at, whatever container each place
     * names: a conversation's matches are matches in its *messages*, so the hits carry the message's
     * id and are still "here". Without this the row draws a breadcrumb, or a subject, for the thing
     * whose name is already the section's heading.
     */
    claimed?: boolean
): HitLocation {
    /**
     * A hit **on the container being searched** is a place inside it, and its ancestry is the panel's
     * own — every row would repeat the breadcrumb of the thing the reader is looking at. The row draws
     * the provider's own name for the position instead, or nothing.
     */
    if (scope !== undefined && (hit.containerId === scope || claimed === true)) {
        return { entries: [], text: "", here: true };
    }

    const entries = hit.path ?? [];

    /** Below what the reader is standing in. `findIndex`, because a hit reached through a link or
     * trimmed by the ACL does not have the scope where a caller would have counted it. */
    const below = scope ? entries.findIndex((entry) => entry.id === scope) + 1 : 0;

    /**
     * And from the application inwards (ADR 0087).
     *
     * A capturing type is what a click actually opens, so where the *mirror* is filed — "Integrations",
     * "Accounts" — is not where the message was said, and naming it spends the row's one muted line on
     * this instance's housekeeping. Outermost, matching `captureFor`: a channel is not a smaller
     * RocketChat.
     */
    const captured = entries.findIndex((entry) => capturesOpen(entry.type));
    const from = Math.max(below, captured === -1 ? 0 : captured);

    const trail = entries.slice(from);
    const kept = trail.length <= KEEP_RATHER_THAN_ELIDE ? trail : trail.slice(-KEEP);
    const text = kept.map((entry) => entry.title).join(" / ");
    return {
        entries: trail,
        text: kept.length < trail.length ? `… / ${text}` : text,
        here: false
    };
}
