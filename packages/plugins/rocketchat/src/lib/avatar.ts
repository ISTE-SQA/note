/**
 * A face for whoever said something.
 *
 * The real one, when there is one: the mirror fetches each participant's picture from RocketChat and
 * stores it as a blob (`service/mirror/people.ts`), so it is served from the platform's own origin and
 * `img-src 'self'` holds with nothing named in it (D4, ADR 0005). A chat is the one place where
 * people are recognised by their picture rather than read by their name, and drawing our own would
 * make the same person look like somebody else in every other client.
 *
 * Initials are the fallback, not the plan — for a message mirrored before the avatars were, and for
 * the moment before the mirror has caught up. Same construction as mail's: a colour that is a pure
 * function of the handle, so it is stable across sessions and machines.
 */

/** FNV-1a: tiny, dependency-free, and stable — the colour must not move between releases. */
function hash(value: string): number {
    let result = 0x811c9dc5;
    for (let index = 0; index < value.length; index += 1) {
        result ^= value.charCodeAt(index);
        result = Math.imul(result, 0x01000193);
    }
    return result >>> 0;
}

/** The first *character*, not the first code unit: an emoji or a surrogate pair must survive. */
function first(word: string): string {
    return [...word][0] ?? "";
}

/**
 * One or two letters for a person. The display name is preferred because that is what a colleague
 * recognises; the handle is the fallback, and something is always better than an empty circle.
 */
export function initialsOf(displayName: string, username: string): string {
    const name = displayName.trim();
    if (name.length > 0) {
        const words = name.split(/\s+/).filter((word) => /\p{L}|\p{N}/u.test(word));
        if (words.length >= 2) {
            return (first(words[0]!) + first(words[words.length - 1]!)).toUpperCase();
        }
        if (words.length === 1) {
            return first(words[0]!).toUpperCase();
        }
    }
    return (first(username) || "?").toUpperCase();
}

/**
 * The colour behind those initials, as an `oklch` pair. `oklch` because its lightness is perceptual:
 * one L across every hue gives circles of the same apparent weight, where HSL makes the yellows glare
 * and the blues disappear.
 */
export function avatarColours(username: string, displayName = ""): { background: string; foreground: string } {
    const hue = hash((username || displayName).toLowerCase()) % 360;
    return {
        background: `oklch(0.72 0.13 ${hue})`,
        foreground: `oklch(0.25 0.06 ${hue})`
    };
}
