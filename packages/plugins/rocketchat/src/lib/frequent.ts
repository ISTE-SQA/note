import { emojiUse } from "@note/editor-document";
import { emojiFor, type Emoji } from "./emoji.js";

/**
 * The reactions this person actually uses, at the top of the picker.
 *
 * A picker of two hundred faces has the same problem a mailbox has: almost everything anybody does is
 * a handful of the same things, and the fast path for those is worth more than the completeness
 * behind it. Every chat client puts a row of recents above the grid for exactly this, and without one
 * the two-letter search is the only fast route to `:thumbsup:` — which is a lot of typing for the
 * emoji somebody uses forty times a day.
 *
 * **Recent *and* often, not either** — the decaying score `emojiUse` keeps in `@note/editor-document`,
 * one record shared with the composer's `:emoji:` menu and the phone's emoji panel, so a face used in
 * any of them is near to hand in all of them.
 *
 * **In `localStorage`, and that is a decision rather than the easy way out.** This is a fact about a
 * pair of hands at one machine, like the chat plugin's unsent prompts (`chat/src/lib/state.ts`) — not
 * a preference worth a row on the server, not worth a write per reaction, and not worth being wrong
 * about if two windows disagree. The cost is that it does not follow you to another browser, which is
 * what every other client's recents do too.
 *
 * Every read is defensive: a private window, cleared site data and a quota that will not take another
 * key all make this throw or answer nonsense, and none of them is a reason for the picker not to draw.
 */

/** How many the picker's own section shows: two rows of the grid, and no scrolling to reach them. */
export const SHOWN = 16;

/**
 * Records that this emoji was used, and ages everything else by one pick.
 *
 * Called where a reaction is *chosen*, not where one is toggled off: taking a reaction back says
 * nothing about wanting it near to hand, and counting it would put the ones somebody keeps undoing at
 * the top of their own picker.
 */
export function rememberReaction(shortcode: string): void {
    emojiUse.remember(shortcode);
}

/**
 * The ones to offer, most used first — and only ones this build (or this server) still knows.
 *
 * An emoji dropped from `emoji.ts` between two releases is a shortcode with no character to draw and
 * no name to fall back to, so it is left out here rather than drawn as an empty square in the row
 * somebody looks at first.
 */
export function frequentReactions(
    limit: number = SHOWN,
    /** A server's custom emoji, which this build's table cannot know (`custom-emoji.ts`). */
    custom?: (shortcode: string) => Emoji | undefined
): Emoji[] {
    return emojiUse
        .ranked()
        .map((shortcode) => emojiFor(shortcode) ?? custom?.(shortcode))
        .filter((emoji): emoji is Emoji => emoji !== undefined)
        .slice(0, limit);
}
