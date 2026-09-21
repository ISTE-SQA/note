import type { MessageInfo } from "./config";

/**
 * All an avatar is drawn from: an address, and a display name when the mail carried one.
 *
 * Not the whole of a `MessageInfo`, because a **recipient** gets a circle too — a folder of our own
 * mail names the person it is *for* — and a recipient is a bare address and nothing else. Narrowing
 * the parameter says so, instead of asking a caller to invent nine fields it has not got.
 */
export type AvatarSubject = Pick<MessageInfo, "from" | "fromName">;

/**
 * A face for a sender, drawn rather than fetched.
 *
 * Every other mail client puts a photo here, and every one of them gets it by asking a third party —
 * Gravatar, a corporate directory, the sender's own domain. **This one cannot**, and that is a rule
 * rather than an omission: plugin code is held to `connect-src 'self'` and `img-src 'self'` (D4,
 * ADR 0007), so a browser request to any outside host is not something this plugin is able to make.
 * Nor should it want to — an avatar lookup keyed by an address tells the party answering it which of
 * their mails you are reading and when, which is a tracking pixel wearing a nicer hat.
 *
 * So the placeholder *is* the avatar: initials on a colour derived from the address, which is stable
 * across sessions and across machines because it is a pure function of the address itself. Two people
 * called Anna Meier get different colours because their addresses differ; the same person is the same
 * colour everywhere the platform draws them.
 *
 * Should real photographs be wanted later, the fetch belongs to the **service** — it can retrieve one
 * and store it as a blob, which is then same-origin like every other image here.
 */

/** Hues that stay legible against both themes at the lightness used below. */
const HUE_COUNT = 360;

/** FNV-1a: tiny, dependency-free, and stable — the colour must not move between releases. */
function hash(value: string): number {
    let result = 0x811c9dc5;
    for (let index = 0; index < value.length; index += 1) {
        result ^= value.charCodeAt(index);
        result = Math.imul(result, 0x01000193);
    }
    return result >>> 0;
}

/**
 * One or two letters for a sender.
 *
 * The display name is preferred because that is what a person recognises; the address is the fallback
 * and its local part is used, since the domain is the half people share. A name in a script with no
 * case distinction, or an address that begins with a digit, still yields its first character — an
 * avatar with something in it beats an empty circle.
 */
export function initialsOf(info: AvatarSubject): string {
    const name = info.fromName.trim();
    if (name.length > 0) {
        const words = name.split(/\s+/).filter((word) => /\p{L}|\p{N}/u.test(word));
        if (words.length >= 2) {
            return (first(words[0]) + first(words[words.length - 1])).toUpperCase();
        }
        if (words.length === 1) {
            return first(words[0]).toUpperCase();
        }
    }
    const local = info.from.split("@")[0] ?? "";
    return (first(local) || "?").toUpperCase();
}

/** The first *character*, not the first code unit: an emoji or a surrogate pair must survive. */
function first(word: string): string {
    return [...word][0] ?? "";
}

/**
 * The colour behind those initials, as a CSS `oklch` pair — background and a foreground that reads on
 * it. `oklch` because its lightness is perceptual: fixing L across every hue gives circles of the same
 * apparent weight, where HSL would make the yellows glare and the blues disappear.
 */
export function avatarColours(info: AvatarSubject): { background: string; foreground: string } {
    const key = (info.from || info.fromName).toLowerCase();
    const hue = hash(key) % HUE_COUNT;
    return {
        background: `oklch(0.72 0.13 ${hue})`,
        // Dark text on a light-but-saturated circle: the same pairing at every hue, so the contrast
        // does not depend on which address happened to hash where.
        foreground: `oklch(0.25 0.06 ${hue})`
    };
}
