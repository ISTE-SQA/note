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
 * **Recent *and* often, not either.** Recency alone loses the one you use constantly the moment you
 * try three others; frequency alone freezes: a face used ten times last year outranks the one this
 * conversation is about, for ever. So a pick is worth {@link FRESH} and every earlier pick decays by
 * {@link DECAY} — an exponential moving score, which is the cheap standard answer and needs one
 * number per emoji rather than a list of timestamps. Something used once today sits above something
 * used twice a month ago, and something used every day stays at the top whatever else happens.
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

/** What one pick is worth. Arbitrary, and only the ratio to {@link DECAY} means anything. */
const FRESH = 1;

/**
 * What every existing score is multiplied by when something is picked.
 *
 * At 0.9, an emoji has to go roughly twenty-two picks unused before one pick of anything else
 * overtakes it — about a day of ordinary reacting, which is the window "recent" should mean here.
 */
const DECAY = 0.9;

/** Below this a score is noise, and keeping it is keeping a face somebody pressed once by mistake. */
const FLOOR = 0.05;

/** How many are kept, which is more than {@link SHOWN} so the row has somewhere to draw from. */
const KEPT = 40;

/** How many the picker's own section shows: two rows of the grid, and no scrolling to reach them. */
export const SHOWN = 16;

const KEY = "note.rocketchat.reactions";

type Scores = Record<string, number>;

function read(): Scores {
    try {
        const raw = globalThis.localStorage?.getItem(KEY);
        const parsed: unknown = raw ? JSON.parse(raw) : undefined;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return {};
        }
        // Filtered rather than trusted: this is a string somebody could have edited, and a NaN in it
        // would sort the whole row into nonsense.
        return Object.fromEntries(
            Object.entries(parsed as Record<string, unknown>).filter(
                (entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1])
            )
        );
    } catch {
        return {};
    }
}

function write(scores: Scores): void {
    try {
        globalThis.localStorage?.setItem(KEY, JSON.stringify(scores));
    } catch {
        // A quota, a private window, site data the browser will not keep: the picker still works, it
        // just starts again tomorrow. There is nothing to tell anybody here.
    }
}

/** Highest score first, and by name where two are level, so the row does not shuffle on a redraw. */
function ranked(scores: Scores): string[] {
    return Object.keys(scores).sort((left, right) => scores[right]! - scores[left]! || left.localeCompare(right));
}

/**
 * Records that this emoji was used, and ages everything else by one pick.
 *
 * Called where a reaction is *chosen*, not where one is toggled off: taking a reaction back says
 * nothing about wanting it near to hand, and counting it would put the ones somebody keeps undoing at
 * the top of their own picker.
 */
export function rememberReaction(shortcode: string): void {
    const scores = read();
    const next: Scores = {};
    for (const [code, score] of Object.entries(scores)) {
        const decayed = score * DECAY;
        if (decayed >= FLOOR) {
            next[code] = decayed;
        }
    }
    next[shortcode] = (next[shortcode] ?? 0) + FRESH;
    write(
        Object.fromEntries(
            ranked(next)
                .slice(0, KEPT)
                .map((code) => [code, next[code]!])
        )
    );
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
    return ranked(read())
        .map((shortcode) => emojiFor(shortcode) ?? custom?.(shortcode))
        .filter((emoji): emoji is Emoji => emoji !== undefined)
        .slice(0, limit);
}
