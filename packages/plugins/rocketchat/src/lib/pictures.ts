/**
 * Pictures a message shows **from somewhere else** — a Giphy GIF, an app's image block, a pasted link
 * to a picture — as opposed to a file somebody uploaded to the chat server.
 *
 * RocketChat draws these in its own client straight from wherever they live. This product cannot, and
 * on purpose: plugin code is held to `img-src 'self'` (D4, ADR 0005), so a reader's browser never asks
 * a third party for anything, and a GIF host never learns who read which room when. The mirror fetches
 * the picture **once**, server-side, when the message arrives (`service/mirror.ts`), and stores it as a
 * file under the message like an upload — after which it is served from this origin, permissioned like
 * the message, cached by the desktop and phone copies like every other blob, and never asked of the
 * picture's host again. That is the same bargain mail strikes for remote images (`loadImages`), minus
 * the click: a mail's picture is a read receipt for one reader, a chat GIF is the same bytes for the
 * whole room and is fetched before anybody reads it.
 *
 * Everything in this file is pure, so the service and the browser read a stored picture the same way.
 */

/** One picture a message shows from a URL, as the mirror stores it on the message's config. */
export interface ChatPicture {
    /** Absolute `http(s)`, or a path on the chat server itself (`/api/apps/…`). */
    url: string;
    /** What the sender or the app called it — Giphy's `/giphy cats`. */
    title?: string;
    /** The size the message claimed, so the box can be reserved before a byte has arrived. */
    width?: number;
    height?: number;
}

/** A fetched picture as the transcript draws it: the platform's URL, its file, and its shape. */
export interface BlockPicture {
    src: string;
    containerId: string;
    width?: number;
    height?: number;
}

/** More than this is a message that is a gallery somebody else's client should draw. */
export const PICTURES_LIMIT = 4;

/**
 * The most one picture may weigh. A GIF from Giphy's `original` rendition is commonly two to eight
 * megabytes; one heavier than this is a video in disguise, and every phone opening the room would pay
 * for it. Giphy's smaller rendition is tried instead (`smallerRendition`), and failing that the
 * message keeps a link to it.
 */
export const PICTURE_MAX_BYTES = 8 * 1024 * 1024;

/** A width or height worth believing: a positive integer of a plausible size. */
function dimension(value: unknown): number | undefined {
    const number = typeof value === "string" ? Number(value) : value;
    return typeof number === "number" && Number.isInteger(number) && number > 0 && number <= 20_000
        ? number
        : undefined;
}

/** A URL the mirror may fetch a picture from: `http(s)` anywhere, or a path on the chat server. */
export function pictureUrl(value: unknown): string | undefined {
    if (typeof value !== "string") {
        return undefined;
    }
    const url = value.trim();
    if (/^https?:\/\/[^\s]+$/i.test(url)) {
        return url;
    }
    // A path on the server itself — an app's public asset. Not `//host`, which is another host.
    return /^\/(?!\/)[^\s]*$/.test(url) ? url : undefined;
}

/** A picture with its claimed size kept only when both halves of it are believable. */
export function picture(url: string, title: unknown, width: unknown, height: unknown): ChatPicture {
    const w = dimension(width);
    const h = dimension(height);
    const named = typeof title === "string" ? title.trim().slice(0, 200) : "";
    return { url, ...(named ? { title: named } : {}), ...(w && h ? { width: w, height: h } : {}) };
}

/** Whether a path names a picture by its extension — the fallback when the server did not say. */
export function looksLikePicture(url: string): boolean {
    try {
        return /\.(gif|png|jpe?g|webp|avif)$/i.test(new URL(url, "http://x").pathname);
    } catch {
        return false;
    }
}

/**
 * The stored pictures off a message's config, read defensively: it is JSON that went through
 * Postgres, and a row written by an older mirror has none.
 */
export function readPictures(value: unknown): ChatPicture[] {
    if (!Array.isArray(value)) {
        return [];
    }
    return value.flatMap((entry) => {
        if (!entry || typeof entry !== "object") {
            return [];
        }
        const raw = entry as Record<string, unknown>;
        const url = pictureUrl(raw.url);
        return url ? [picture(url, raw.title, raw.width, raw.height)] : [];
    });
}

/**
 * Giphy's smaller rendition of the same GIF, for one that is over {@link PICTURE_MAX_BYTES}.
 *
 * Every Giphy GIF has a `giphy-downsized.gif` beside its `giphy.gif`, which Giphy keeps under two
 * megabytes — the same animation, smaller. Undefined for anything that is not a Giphy original.
 */
export function smallerRendition(url: string): string | undefined {
    try {
        const parsed = new URL(url);
        if (!/(^|\.)giphy\.com$/i.test(parsed.hostname) || !/\/giphy\.gif$/i.test(parsed.pathname)) {
            return undefined;
        }
        parsed.pathname = parsed.pathname.replace(/\/giphy\.gif$/i, "/giphy-downsized.gif");
        return parsed.toString();
    } catch {
        return undefined;
    }
}

/** What a picture's bytes are, read from the bytes — the header a server sends is not always right. */
export interface Sniffed {
    contentType: string;
    width?: number;
    height?: number;
}

/**
 * The type and size of a GIF, PNG, JPEG or WebP, from its first bytes. Undefined for anything else,
 * which is how the mirror refuses a "picture" that is an HTML error page.
 *
 * From the bytes because the header lies: RocketChat serves every custom emoji as `image/jpeg`,
 * GIFs included, and a stored blob labelled wrongly is drawn wrongly by everything downstream.
 */
export function sniffImage(bytes: Uint8Array): Sniffed | undefined {
    const at = (index: number): number => bytes[index] ?? 0;
    const ascii = (from: number, length: number): string => String.fromCharCode(...bytes.subarray(from, from + length));
    const le16 = (index: number): number => at(index) | (at(index + 1) << 8);
    const be16 = (index: number): number => (at(index) << 8) | at(index + 1);
    const be32 = (index: number): number => ((at(index) << 24) | (at(index + 1) << 16) | be16(index + 2)) >>> 0;
    const sized = (contentType: string, width: number, height: number): Sniffed =>
        width > 0 && height > 0 ? { contentType, width, height } : { contentType };

    if (ascii(0, 4) === "GIF8") {
        return sized("image/gif", le16(6), le16(8));
    }
    if (at(0) === 0x89 && ascii(1, 3) === "PNG") {
        return sized("image/png", be32(16), be32(20));
    }
    if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") {
        const chunk = ascii(12, 4);
        if (chunk === "VP8X") {
            return sized(
                "image/webp",
                1 + (at(24) | (at(25) << 8) | (at(26) << 16)),
                1 + (at(27) | (at(28) << 8) | (at(29) << 16))
            );
        }
        if (chunk === "VP8L") {
            const bits = (at(21) | (at(22) << 8) | (at(23) << 16) | (at(24) << 24)) >>> 0;
            return sized("image/webp", (bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
        }
        if (chunk === "VP8 ") {
            return sized("image/webp", le16(26) & 0x3fff, le16(28) & 0x3fff);
        }
        return { contentType: "image/webp" };
    }
    if (at(0) === 0xff && at(1) === 0xd8) {
        // Walk the segments to the first start-of-frame, which carries the size.
        let index = 2;
        while (index + 9 < bytes.length) {
            if (at(index) !== 0xff) {
                index += 1;
                continue;
            }
            const marker = at(index + 1);
            if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
                return sized("image/jpeg", be16(index + 7), be16(index + 5));
            }
            if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01 || marker === 0xff) {
                index += marker === 0xff ? 1 : 2;
                continue;
            }
            index += 2 + be16(index + 2);
        }
        return { contentType: "image/jpeg" };
    }
    return undefined;
}

/** A file name for a fetched picture: the URL's last segment, or one made up from its type. */
export function pictureName(url: string, contentType: string): string {
    const extension = contentType.split("/")[1]?.replace("jpeg", "jpg") ?? "img";
    let last = "";
    try {
        last = decodeURIComponent(new URL(url, "http://x").pathname.split("/").pop() ?? "");
    } catch {
        last = "";
    }
    const clean = last.replace(/[^\w.-]+/g, "_").slice(0, 80);
    return clean && /\.\w+$/.test(clean) ? clean : `${clean || "picture"}.${extension}`;
}

/** What a picture is called where a line of words is wanted: its title, or what kind of picture it is. */
export function pictureLabel(picture: ChatPicture): string {
    if (picture.title) {
        return picture.title;
    }
    try {
        return /\.gif$/i.test(new URL(picture.url, "http://x").pathname) || /giphy\./i.test(picture.url)
            ? "GIF"
            : "Picture";
    } catch {
        return "Picture";
    }
}
