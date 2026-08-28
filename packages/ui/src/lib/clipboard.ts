/**
 * Copying and pasting where `navigator.clipboard` may not exist.
 *
 * The async clipboard API is **secure-context only**. On an origin without a certificate
 * `navigator.clipboard` is `undefined`, so `navigator.clipboard.writeText(…)` is not a rejected
 * promise but a synchronous `TypeError` — which, thrown from a click handler, is an uncaught error
 * and a button that does nothing.
 *
 * Writing has a real fallback: `document.execCommand("copy")` over a selected off-screen textarea,
 * which is deprecated and universally implemented, and which works without a secure context.
 *
 * **Reading does not.** There is no permissioned read outside a secure context and
 * `execCommand("paste")` is refused by every browser, so `readClipboardFlavours` answers with what
 * it has — nothing — and the caller shows no menu item rather than a broken one. The user's own
 * Ctrl+V still arrives as a `paste` event with its `DataTransfer`, which is untouched by any of
 * this; only reading the clipboard *without* a paste gesture is lost.
 */

/** Whether the clipboard can be read at all here. False on any non-secure origin. */
export function canReadClipboard(): boolean {
    return typeof navigator !== "undefined" && typeof navigator.clipboard?.read === "function";
}

/**
 * Put text on the clipboard. Resolves to whether it landed, and never rejects — a caller showing a
 * "Copied" tick wants a boolean, not a try/catch.
 */
export async function copyText(text: string): Promise<boolean> {
    if (typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function") {
        try {
            await navigator.clipboard.writeText(text);
            return true;
        } catch {
            // Denied, or the document is not focused. The fallback below fails the same way and
            // costs nothing to try.
        }
    }
    return copyWithExecCommand(text);
}

/**
 * Read the clipboard, preferring the richest of `types` each item offers. Returns the flavours it
 * could get, which on a non-secure origin is an empty object.
 */
export async function readClipboardFlavours(types: readonly string[]): Promise<Record<string, string>> {
    const flavours: Record<string, string> = {};
    if (typeof navigator === "undefined" || navigator.clipboard === undefined) {
        return flavours;
    }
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
        if (typeof navigator.clipboard.readText === "function") {
            flavours["text/plain"] = await navigator.clipboard.readText();
        }
    } catch {
        // Nothing to be had.
    }
    return flavours;
}

/**
 * The pre-async-clipboard way: select text in an off-screen textarea and let the document copy it.
 * `readonly` is deliberately not set — iOS refuses to select a read-only field — and the element is
 * appended to the body rather than to the active root, because `execCommand` acts on the document's
 * selection and a shadow root's selection is not it.
 */
function copyWithExecCommand(text: string): boolean {
    if (typeof document === "undefined" || typeof document.execCommand !== "function") {
        return false;
    }
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("aria-hidden", "true");
    area.tabIndex = -1;
    area.style.position = "fixed";
    area.style.top = "0";
    area.style.left = "0";
    area.style.width = "1px";
    area.style.height = "1px";
    area.style.padding = "0";
    area.style.border = "none";
    area.style.outline = "none";
    area.style.boxShadow = "none";
    area.style.background = "transparent";
    area.style.opacity = "0";

    // Duck-typed, not `instanceof HTMLElement`: this runs in a `finally`, and a constructor that is
    // not a global there throws over the top of the result the caller was about to get.
    const previous = document.activeElement as { focus?: (options?: FocusOptions) => void } | null;
    document.body.append(area);
    try {
        area.focus({ preventScroll: true });
        area.select();
        area.setSelectionRange(0, text.length);
        return document.execCommand("copy");
    } catch {
        return false;
    } finally {
        area.remove();
        if (typeof previous?.focus === "function") {
            previous.focus({ preventScroll: true });
        }
    }
}
