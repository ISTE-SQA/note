declare global {
    interface Window {
        EXCALIDRAW_ASSET_PATH?: string | string[];
    }
}

/**
 * Where the editor's fonts come from — and where they emphatically do not.
 *
 * Excalidraw's handwriting fonts are loaded at runtime rather than shipped in its stylesheet. Two
 * things have to be true for that to work inside this product, and this module is both of them.
 *
 * ## 1. The files are ours, on our origin
 *
 * They are copied into this plugin's assets by `vite.config.ts` and pointed at here, resolved against
 * *this module's* URL so the answer is the platform's asset proxy whatever origin the plugin was
 * served from.
 *
 * It is a module of its own because of when it has to run: Excalidraw builds its font sources while
 * its own module body is evaluated, and an assignment in a file that *imports* Excalidraw happens
 * after that. Every file that pulls in the editor imports this one first.
 *
 * ## 2. The library's CDN fallback never fires
 *
 * Excalidraw puts a second source on every font — `https://esm.sh/@excalidraw/...` — and there is no
 * option to turn it off. `font-src 'self'` (D4) blocks it, so nothing leaves the page either way, but
 * the browser still *attempts* it: a dozen CSP violations in the console every time a drawing opens,
 * which is indistinguishable from something being broken.
 *
 * So the fallback is removed before the browser ever sees it, by way of the one constructor every one
 * of those sources goes through. The shim is deliberately timid — it drops a source only when it is
 * that CDN and only when a same-origin source remains, and hands back the original string in any case
 * it does not recognise, so a font it was not written for is loaded exactly as it would have been.
 */

window.EXCALIDRAW_ASSET_PATH = import.meta.url.replace(/[^/]+$/, "excalidraw/");

const FALLBACK_HOST = "https://esm.sh/";

/** Splits a `src` list on the commas between sources, ignoring the ones inside `url(...)`. */
function withoutFallbackSource(source: string): string {
    const sources = source
        .split(/,(?![^(]*\))/)
        .map((part) => part.trim())
        .filter(Boolean);
    const local = sources.filter((part) => !part.includes(FALLBACK_HOST));
    return local.length > 0 && local.length < sources.length ? local.join(", ") : source;
}

const NativeFontFace = window.FontFace;

class NoteFontFace extends NativeFontFace {
    constructor(family: string, source: string | BufferSource, descriptors?: FontFaceDescriptors) {
        super(family, typeof source === "string" ? withoutFallbackSource(source) : source, descriptors);
    }
}

window.FontFace = NoteFontFace;

export {};
