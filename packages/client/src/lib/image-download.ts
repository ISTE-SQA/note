import type { PreviewableImage } from "@note/plugin-api";
import { extensionForType } from "@note/protocol";

/**
 * **Saving the picture the viewer shows** (`ImagePreview.vue`), through a link: never a `fetch`.
 *
 * A picture the platform stores is downloaded by its own route with `download=1`: the bytes stream to
 * disk under the server's filename, and the media cookie a navigation sends is what authorises it
 * (ADR 0005), as the file view's download does. Anything else a plugin hands the viewer — a `blob:` it
 * made, a `data:` URI, a same-origin route such as a mail's image proxy — is a link with `download`
 * set to the best name the picture offers. A `fetch` would have been the obvious way to read those,
 * and the shell's CSP (`connect-src 'self'`) refuses one for `blob:` and `data:`, which `img-src`
 * allows: the picture showed and could not be read.
 */
export function downloadImage(image: PreviewableImage): void {
    const stored = platformDownload(image.src);
    save(stored ?? image.src, stored ? "" : imageFileName(image));
}

/** The platform's download URL for a stored blob's picture, or undefined for any other `src`. */
export function platformDownload(src: string): string | undefined {
    let url: URL;
    try {
        url = new URL(src, location.origin);
    } catch {
        return undefined;
    }
    if (url.origin !== location.origin || !/^\/api\/blobs\/[^/]+\/content$/.test(url.pathname)) {
        return undefined;
    }
    url.searchParams.set("download", "1");
    return url.pathname + url.search;
}

/**
 * The name to save a picture under: its caption or alt text when either is already a file name (a
 * file's thumbnail is captioned with it), else the last part of its URL when that is one, else
 * `image` with the extension a `data:` URI's type says — and with none for a `blob:`, whose type a
 * page cannot read without the `fetch` the CSP refuses; the browser then names it by its type.
 */
export function imageFileName(image: PreviewableImage): string {
    const named = [image.caption, image.alt, lastSegment(image.src)].find(
        (candidate): candidate is string => candidate !== undefined && /\.[a-z0-9]{2,5}$/i.test(candidate.trim())
    );
    if (named) {
        return named.trim().replace(/[\\/:*?"<>|]/g, "_");
    }
    const extension = extensionForType(/^data:([^;,]+)/.exec(image.src)?.[1]);
    return extension ? `image.${extension}` : "image";
}

function lastSegment(src: string): string | undefined {
    if (!/^https?:|^\//.test(src)) {
        return undefined;
    }
    try {
        const segment = new URL(src, location.origin).pathname.split("/").pop();
        return segment ? decodeURIComponent(segment) : undefined;
    } catch {
        return undefined;
    }
}

/** Starts a download of `href` through a link; an empty `name` leaves it to the server's. */
function save(href: string, name: string): void {
    const link = document.createElement("a");
    link.href = href;
    link.download = name;
    link.rel = "noopener";
    document.body.append(link);
    link.click();
    link.remove();
}
