import { EMOJI_ROWS } from "./emoji-data.js";

/**
 * Emoji by `:shortcode:`, named the way RocketChat names them.
 *
 * ## Why shortcodes are the source
 *
 * A document is its markdown (ADR 0001), and the markdown is what a RocketChat composer sends. Writing
 * `:tada:` into the source rather than `🎉` means the message leaves exactly as typed and RocketChat
 * draws it with its own set, and a message that comes back through the mirror with `:tada:` in it is
 * already in this dialect. Nothing converts in either direction. Everything that is *not* RocketChat —
 * the HTML a mail is sent as, the clipboard, the text projection, a title — gets the character.
 *
 * ## Why these names
 *
 * RocketChat's emoji are JoyPixels' (`emoji-toolkit`), which are nearly GitHub's and differ in exactly
 * the places a person would guess: `:thumbsup:` against `:+1:`, `:slight_smile:` against
 * `:slightly_smiling_face:`. JoyPixels lists the other spellings as alternates, so both are read;
 * completion always writes the canonical one, which is the one RocketChat itself sends back.
 *
 * An unknown name is not an emoji. `:foo:` stays text, and so does `12:30:45` — which is what keeps a
 * timestamp or a Python slice from turning into a picture.
 */

export interface Emoji {
    /** The canonical shortcode, without colons: `thumbsup`. */
    name: string;
    char: string;
    /** Other names that mean the same emoji: `+1`, `thumbs_up`. */
    alternates: readonly string[];
    /** Space-separated words to find it by. Empty for a skin-tone variant, which is found by its base. */
    keywords: string;
    /** Position in JoyPixels' order — faces first — which is the tie-break for a search. */
    order: number;
}

/** What a shortcode's name may contain. `ñ` is for `:piñata:`. */
export const EMOJI_NAME = /^[a-z0-9_+\-ñ]+$/;

/** The longest name in the table is 38 characters; anything longer between colons is not a shortcode. */
export const EMOJI_NAME_LIMIT = 48;

let entries: Emoji[] | undefined;
let byName: Map<string, Emoji> | undefined;

function load(): { entries: Emoji[]; byName: Map<string, Emoji> } {
    if (!entries || !byName) {
        entries = EMOJI_ROWS.map((row, order) => {
            const [name = "", char = "", alternates = "", keywords = ""] = row.split("\t");
            return { name, char, alternates: alternates ? alternates.split(" ") : [], keywords, order };
        });
        byName = new Map();
        // Canonical names first, so an alternate that happens to equal another emoji's own name never
        // shadows it.
        for (const entry of entries) {
            byName.set(entry.name, entry);
        }
        for (const entry of entries) {
            for (const alternate of entry.alternates) {
                if (!byName.has(alternate)) {
                    byName.set(alternate, entry);
                }
            }
        }
    }
    return { entries, byName };
}

/** The emoji a name (or an alternate name) stands for. Colons are tolerated. */
export function emojiNamed(name: string): Emoji | undefined {
    return load().byName.get(name.replace(/^:|:$/g, ""));
}

/**
 * The emoji whose shortcode is at `pos` in `text`, and where it ends — or null.
 *
 * Shared by the markdown parser and {@link replaceShortcodes}, so that "is this an emoji" has one
 * answer.
 */
export function matchShortcode(text: string, pos: number): { emoji: Emoji; to: number } | null {
    if (text.charCodeAt(pos) !== 58 /* : */) {
        return null;
    }
    const close = text.indexOf(":", pos + 1);
    if (close < 0 || close - pos - 1 > EMOJI_NAME_LIMIT) {
        return null;
    }
    const name = text.slice(pos + 1, close);
    if (!EMOJI_NAME.test(name)) {
        return null;
    }
    const emoji = emojiNamed(name);
    return emoji ? { emoji, to: close + 1 } : null;
}

/**
 * Every known shortcode in a run of plain text, replaced by its character.
 *
 * For text that leaves as text and not as markdown — a mail's plain-text part. Markdown goes through
 * the parser instead, which knows that `:tada:` inside backticks is code.
 */
export function replaceShortcodes(text: string): string {
    let out = "";
    let pos = 0;
    for (let colon = text.indexOf(":"); colon >= 0; colon = text.indexOf(":", colon + 1)) {
        const match = matchShortcode(text, colon);
        if (match) {
            out += text.slice(pos, colon) + match.emoji.char;
            pos = match.to;
            // The closing colon is consumed; the next search starts after it.
            colon = match.to - 1;
        }
    }
    return out + text.slice(pos);
}

/** Every emoji in JoyPixels' order, without the skin-tone variants: what a picker lays out. */
export function pickerEmoji(): Emoji[] {
    return load().entries.filter((emoji) => !/_tone[1-5]$/.test(emoji.name));
}

/**
 * The emoji a half-typed name could be, best first.
 *
 * Ranked in bands — the name itself, a name starting with the query, an alternate starting with it, a
 * name containing it, a keyword starting with it — and by JoyPixels' order within a band, which puts
 * faces and hands before flags and so `:th` offers 👍 before 🇹🇭. Skin-tone variants are left out
 * unless the query asks for a tone, or the list for `:hand` would be six of every hand.
 */
export function searchEmoji(query: string, limit = 50): Emoji[] {
    const needle = query.toLowerCase().replace(/^:|:$/g, "");
    if (!needle) {
        return load().entries.slice(0, limit);
    }
    const wantsTone = needle.includes("tone");
    const ranked: { emoji: Emoji; band: number }[] = [];
    for (const emoji of load().entries) {
        if (!wantsTone && /_tone[1-5]$/.test(emoji.name)) {
            continue;
        }
        const band = emojiBand(emoji, needle);
        if (band !== null) {
            ranked.push({ emoji, band });
        }
    }
    ranked.sort((a, b) => a.band - b.band || a.emoji.order - b.emoji.order);
    return ranked.slice(0, limit).map((entry) => entry.emoji);
}

/**
 * How well `emoji` matches a lower-case query, as {@link searchEmoji} ranks it: 0 the name itself, 1 a
 * name starting with it, 2 an alternate starting with it, 3 a name containing it, 4 a keyword starting
 * with it; null for no match. Exported so a menu merging other emoji into the list can rank them alike.
 */
export function emojiBand(emoji: Emoji, needle: string): number | null {
    if (emoji.name === needle) {
        return 0;
    }
    if (emoji.name.startsWith(needle)) {
        return 1;
    }
    if (emoji.alternates.some((alternate) => alternate.startsWith(needle))) {
        return 2;
    }
    if (emoji.name.includes(needle)) {
        return 3;
    }
    if (emoji.keywords.split(" ").some((word) => word.startsWith(needle))) {
        return 4;
    }
    return null;
}
