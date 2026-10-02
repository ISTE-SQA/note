/**
 * Copying and pasting, over the async clipboard API.
 *
 * It is secure-context only, which is no constraint here: this app is served over localhost or HTTPS
 * and nothing else. What is left in this file is the two things the API does not do for a caller —
 * answer with a boolean instead of a rejection, and prefer the richest flavour on the clipboard — and
 * the one browser difference worth carrying, which is that Firefox has no `clipboard.read`.
 *
 * A `document.execCommand("copy")` fallback over an off-screen textarea used to sit under `copyText`
 * for an origin without a certificate. It went with that case (2026-09-16).
 */

/** Whether the clipboard can be read at all here — false in a browser without `clipboard.read`. */
export function canReadClipboard(): boolean {
    return typeof navigator.clipboard?.read === "function";
}

/**
 * Put text on the clipboard. Resolves to whether it landed, and never rejects — a caller showing a
 * "Copied" tick wants a boolean, not a try/catch. False is denied, or a document that is not focused.
 */
export async function copyText(text: string): Promise<boolean> {
    try {
        await navigator.clipboard.writeText(text);
        return true;
    } catch {
        return false;
    }
}

/**
 * Read the clipboard, preferring the richest of `types` each item offers. Returns the flavours it
 * could get, which is nothing at all when the read was refused.
 */
export async function readClipboardFlavours(types: readonly string[]): Promise<Record<string, string>> {
    const flavours: Record<string, string> = {};
    try {
        for (const item of await navigator.clipboard.read()) {
            for (const type of types) {
                if (item.types.includes(type)) {
                    flavours[type] = await (await item.getType(type)).text();
                }
            }
        }
        return flavours;
    } catch {
        // Denied, or a browser without the async read. Text is worth one more attempt.
    }
    try {
        flavours["text/plain"] = await navigator.clipboard.readText();
    } catch {
        // Nothing to be had.
    }
    return flavours;
}

/**
 * Put a picture that is on the screen on the clipboard, as PNG. Resolves to whether it landed, and
 * never rejects, like {@link copyText}.
 *
 * **Drawn, not fetched.** The pictures in this product are object URLs over bytes read through the
 * API, and `connect-src 'self'` will not let `fetch` read a `blob:` URL back — but the `<img>` already
 * holds the decoded picture, a same-origin one leaves a canvas untainted, and PNG is the one image
 * type every clipboard implementation takes. The blob is handed over as a promise so the write starts
 * inside the gesture that asked for it, which Safari insists on.
 *
 * It exists because the platform's own "Copy image" is not there to rely on: the desktop app is
 * Electron, which draws no context menu at all, and Android's WebView offers nothing on a long press.
 */
export async function copyImage(image: HTMLImageElement): Promise<boolean> {
    try {
        if (!image.complete || image.naturalWidth === 0) {
            await image.decode();
        }
        const canvas = document.createElement("canvas");
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        const context = canvas.getContext("2d");
        if (!context) {
            return false;
        }
        context.drawImage(image, 0, 0);
        const png = new Promise<Blob>((resolve, reject) =>
            canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("no picture"))), "image/png")
        );
        await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
        return true;
    } catch {
        return false;
    }
}
