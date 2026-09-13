/**
 * A sender's colours, adapted to a dark reader (the approach Outlook takes).
 *
 * ## The problem
 *
 * A mail's HTML is styled for a white page. Drawn in a dark window it lands in one of three states,
 * and two of them are broken: a mail that styles nothing takes the reader's colours and is fine; one
 * that paints its own white backgrounds is a glaring rectangle in a dark page; and one that sets only
 * its **text** colour — `#333` on the assumption of white under it — is dark grey on near-black, which
 * is not readable at all.
 *
 * ## What mail clients do about it
 *
 * - **Honour the sender's own dark mode.** A mail that says `color-scheme: light dark` or carries
 *   `@media (prefers-color-scheme: dark)` has styled itself for both, and is left alone.
 * - **Put it on paper** (Apple Mail, for a mail with its own colours): a light page inside the dark
 *   window. Always readable, never what the reader chose.
 * - **Invert every colour** (the Gmail apps): readable, but it turns brand colours and photographs
 *   of text into their negatives.
 * - **Adapt the lightness and keep the hue** (Outlook): a light background becomes a dark one of
 *   the same tint, dark text becomes light text, and anything already dark enough stays as it is.
 *   A per-message control shows the original.
 *
 * This file is the last of those, because it is the only one that looks like the reader's theme and
 * still like the sender's mail. Images are never touched.
 *
 * ## How
 *
 * The frame is same-origin (`MailHtmlView.vue`), so the host can read each element's **computed**
 * colours — which is what makes this work for every way a mail sets them: inline styles, a `<style>`
 * block, `bgcolor`, inherited text colour — and write the adapted value back inline, `!important`,
 * which beats anything the sender's stylesheet declares. Nothing in the frame runs; this is the host
 * editing a document it can already read.
 *
 * The lightness is flipped in OKLab rather than HSL, because OKLab's lightness is perceptual: HSL
 * calls pure yellow and pure blue equally light, and flipping them by that measure makes yellow text
 * vanish on a dark page.
 */

/** A colour as the browser computes it: 0–255 channels, alpha 0–1. */
export interface Rgba {
    r: number;
    g: number;
    b: number;
    a: number;
}

/** Reads `rgb(…)`/`rgba(…)` — the only shapes `getComputedStyle` returns for a colour. */
export function parseComputedColour(value: string): Rgba | undefined {
    const match = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i.exec(value.trim());
    if (!match) {
        return undefined;
    }
    const alphaText = match[4];
    const alpha =
        alphaText === undefined
            ? 1
            : alphaText.endsWith("%")
              ? Number(alphaText.slice(0, -1)) / 100
              : Number(alphaText);
    return { r: Number(match[1]), g: Number(match[2]), b: Number(match[3]), a: alpha };
}

function toLinear(channel: number): number {
    const c = channel / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function fromLinear(value: number): number {
    const c = value <= 0.0031308 ? 12.92 * value : 1.055 * value ** (1 / 2.4) - 0.055;
    return Math.round(Math.min(1, Math.max(0, c)) * 255);
}

/** sRGB to OKLab (Björn Ottosson's matrices). */
function toOklab({ r, g, b }: Rgba): { L: number; a: number; b: number } {
    const lr = toLinear(r);
    const lg = toLinear(g);
    const lb = toLinear(b);
    const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
    const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
    const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
    return {
        L: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
        a: 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
        b: 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
    };
}

function fromOklab(L: number, a: number, b: number, alpha: number): Rgba {
    const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
    const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
    const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
    return {
        r: fromLinear(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
        g: fromLinear(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
        b: fromLinear(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
        a: alpha
    };
}

/** What a colour is doing, which decides which way it may move. */
export type ColourRole = "text" | "background" | "border";

/**
 * The darkest a text colour may be and the lightest a background may be, in OKLab lightness.
 *
 * Chosen so that the worst pair this can produce — the lightest allowed background under the darkest
 * allowed text — still reads: 0.70 on 0.32 is roughly 4.5:1, the WCAG body-text threshold.
 */
const TEXT_FLOOR = 0.7;
const BACKGROUND_CEILING = 0.32;

/**
 * The colour a dark reader should see in place of `colour`, or `undefined` when it is fine as it is.
 *
 * - **Text** darker than the floor is flipped (`1 − L`) and lifted to at least the floor; text that
 *   is already light stays — a white headline on a blue banner is correct in both themes.
 * - **Backgrounds** lighter than the ceiling are flipped and held under it; a dark one stays. Colour
 *   is kept but damped a little, because a saturated tint that was pleasant at L=0.95 is garish at 0.2.
 * - **Borders** follow backgrounds, but gentler, so a hairline stays a hairline rather than vanishing.
 * - A fully transparent colour is never touched: it paints nothing, and giving it a value would paint.
 */
export function adaptColour(colour: Rgba, role: ColourRole): Rgba | undefined {
    if (colour.a === 0) {
        return undefined;
    }
    const { L, a, b } = toOklab(colour);
    if (role === "text") {
        if (L >= TEXT_FLOOR) {
            return undefined;
        }
        return fromOklab(Math.max(TEXT_FLOOR, 1 - L), a, b, colour.a);
    }
    const ceiling = role === "border" ? 0.45 : BACKGROUND_CEILING;
    if (L <= ceiling) {
        return undefined;
    }
    const damp = role === "background" ? 0.75 : 0.85;
    return fromOklab(Math.min(ceiling, 1 - L + 0.08), a * damp, b * damp, colour.a);
}

export function formatColour({ r, g, b, a }: Rgba): string {
    return a >= 1 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${Math.round(a * 1000) / 1000})`;
}

/** The properties read and rewritten, with the role each one plays. */
const PROPERTIES: [string, ColourRole][] = [
    ["color", "text"],
    ["background-color", "background"],
    ["border-top-color", "border"],
    ["border-right-color", "border"],
    ["border-bottom-color", "border"],
    ["border-left-color", "border"]
];

/** Elements whose pixels are the sender's picture rather than a colour to adapt. */
const UNTOUCHED = new Set(["IMG", "SVG", "VIDEO", "CANVAS", "PICTURE"]);

/**
 * Whether the sender styled this mail for a dark reader themselves.
 *
 * Read off the markup rather than the rendered frame, because what it looks for is a *declaration*:
 * a `color-scheme` naming dark, or a stylesheet with a `prefers-color-scheme: dark` rule in it.
 */
export function declaresDarkSupport(html: string): boolean {
    return /prefers-color-scheme\s*:\s*dark/i.test(html) || /color-scheme\s*:[^;"'}]*\bdark\b/i.test(html);
}

/**
 * Adapts every element of a rendered mail in place. Returns how many colours it changed.
 *
 * Computed values are all read **before** any is written: a write invalidates style, and reading
 * after one forces a recalculation per element — a newsletter of two thousand cells went from one
 * layout to two thousand of them.
 */
export function adaptDocument(document: Document): number {
    const view = document.defaultView;
    if (!view) {
        return 0;
    }
    const writes: [HTMLElement, string, string][] = [];
    for (const element of Array.from(document.body.querySelectorAll<HTMLElement>("*"))) {
        if (UNTOUCHED.has(element.tagName.toUpperCase()) || !("style" in element)) {
            continue;
        }
        const computed = view.getComputedStyle(element);
        for (const [property, role] of PROPERTIES) {
            if (role === "border" && computed.getPropertyValue(property.replace("-color", "-style")) === "none") {
                continue;
            }
            const parsed = parseComputedColour(computed.getPropertyValue(property));
            const adapted = parsed ? adaptColour(parsed, role) : undefined;
            if (adapted) {
                writes.push([element, property, formatColour(adapted)]);
            }
        }
    }
    for (const [element, property, value] of writes) {
        element.style.setProperty(property, value, "important");
    }
    return writes.length;
}
