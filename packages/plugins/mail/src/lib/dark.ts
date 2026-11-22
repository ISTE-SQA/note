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
 *   `@media (prefers-color-scheme: dark)` has styled itself for both, and is left alone. Every client
 *   below does this first, and so does this file.
 * - **Strip the colours** (Thunderbird): drop what the sender declared and paint white on black, per
 *   element. Never unreadable, and it loses the message — Mozilla bug 1993913 is somebody asking why
 *   the text their sender coloured came out white like everything else.
 * - **Put it on paper** (Apple Mail, for a mail with its own colours): a light page inside the dark
 *   window. Always readable, never what the reader chose. That is what this plugin's per-message
 *   switch does (`MailEntry.vue`), which is the right shape for an escape hatch and the wrong one for
 *   a default.
 * - **Invert every colour** (the Gmail apps): readable, but it turns brand colours and photographs
 *   of text into their negatives.
 * - **Adapt the lightness and keep the hue** (Outlook; Dark Reader, whose implementation is the one
 *   worth reading): a light background becomes a dark one of the same tint, dark text becomes light
 *   text, and anything already dark enough stays as it is. A per-message control shows the original.
 *
 * This file is the last of those, because it is the only one that looks like the reader's theme and
 * still like the sender's mail. Images are never touched.
 *
 * It lands close to Dark Reader's `modify-colors.ts` without having been copied from it, which is
 * reassuring rather than surprising — there are not many ways to do this well. Where it differs:
 * Dark Reader works in HSL and this works in OKLab (see below); its background ceiling is HSL `0.4`
 * and this one is OKLab `0.4`, which is darker; and its text floor is low enough (HSL `0.55`) that a
 * mid-grey on a mid-light card can come out under 4.5:1, where the floor here is set so that the
 * worst pair this can produce still passes. Its border rule and the one here are the same idea
 * arrived at twice, and the comment on it below says why.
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

/** A colour in OKLab: perceptual lightness 0–1 and the two colour axes. */
export interface Oklab {
    L: number;
    a: number;
    b: number;
}

/**
 * The reader's page colour as the browser hands it over, in OKLab. `undefined` for anything else.
 *
 * **Not what `index.css` says.** The tokens are written `oklch(…)`, and the production build rewrites
 * them: `#030712` for a browser without wide-gamut colour, then `lab(1.90334% .278696 -5.48866)` inside
 * an `@supports` that every current browser passes — so `lab()` is what `getComputedStyle` returns in
 * the app, and `oklch()` only in a unit test. This read only `oklch`, hex and `rgb`, so the surface
 * came back `undefined`, the adaptation fell back to {@link NEUTRAL_SURFACE}, and every white mail was
 * `#242424` in a blue-black page — the grey panel the previous fix was for, back through the one door
 * its test never opened. Hence every notation the build could plausibly emit: `oklch`, `oklab`,
 * `lab`, `lch`, hex and `rgb`.
 */
export function parseThemeColour(value: string): Oklab | undefined {
    const text = value.trim();
    const functional = /^(oklch|oklab|lab|lch)\(\s*([^)]*?)\s*\)$/i.exec(text);
    if (functional) {
        return parseFunctional(functional[1]!.toLowerCase(), functional[2]!);
    }
    const hex = /^#([\da-f]{3}|[\da-f]{6})$/i.exec(text);
    if (hex) {
        const digits = hex[1]!.length === 3 ? [...hex[1]!].map((digit) => digit + digit).join("") : hex[1]!;
        const channel = (at: number): number => parseInt(digits.slice(at, at + 2), 16);
        return toOklab({ r: channel(0), g: channel(2), b: channel(4), a: 1 });
    }
    const rgb = parseComputedColour(text);
    return rgb ? toOklab(rgb) : undefined;
}

/**
 * The inside of `oklch(…)`, `oklab(…)`, `lab(…)` or `lch(…)`: three components and an optional alpha,
 * which a page colour does not need. Percentages are scaled the way CSS Color 4 scales them — a
 * lightness of 100% is 1 in OK space and 100 in CIE space, a chroma or axis of 100% is 0.4 and 150 or
 * 125 — and `none` is zero.
 */
function parseFunctional(space: string, inside: string): Oklab | undefined {
    const parts = inside.split("/")[0]!.trim().split(/\s+/);
    if (parts.length !== 3) {
        return undefined;
    }
    const ok = space.startsWith("ok");
    const polar = space.endsWith("ch");
    // Lightness, then chroma and hue for the polar forms or the two axes for the others.
    const axis = polar ? (ok ? 0.4 : 150) : ok ? 0.4 : 125;
    const scales = [ok ? 1 : 100, axis, polar ? 1 : axis];
    const values = parts.map((part, index) => {
        if (part === "none") {
            return 0;
        }
        const number = Number(part.replace(/%$|deg$/, ""));
        return part.endsWith("%") ? (number / 100) * scales[index]! : number;
    });
    if (values.some((component) => !Number.isFinite(component))) {
        return undefined;
    }
    const [L, first, second] = values as [number, number, number];
    const [a, b] = polar
        ? [first * Math.cos((second * Math.PI) / 180), first * Math.sin((second * Math.PI) / 180)]
        : [first, second];
    return ok ? { L, a, b } : cieLabToOklab(L, a, b);
}

/**
 * CIE Lab (D50, as CSS defines it) to OKLab: Lab to XYZ, Bradford-adapted to D65, then Ottosson's
 * XYZ-to-LMS matrix. Straight through rather than via 8-bit sRGB, which would round a near-black page
 * to the nearest step and clamp anything outside sRGB.
 */
function cieLabToOklab(L: number, a: number, b: number): Oklab {
    const kappa = 24389 / 27;
    const epsilon = 216 / 24389;
    const fy = (L + 16) / 116;
    const fx = fy + a / 500;
    const fz = fy - b / 200;
    const x = ((fx ** 3 > epsilon ? fx ** 3 : (116 * fx - 16) / kappa) * 0.3457) / 0.3585;
    const y = L > kappa * epsilon ? fy ** 3 : L / kappa;
    const z = ((fz ** 3 > epsilon ? fz ** 3 : (116 * fz - 16) / kappa) * (1 - 0.3457 - 0.3585)) / 0.3585;
    const X = 0.9554734527042182 * x - 0.023098536874261423 * y + 0.0632593086610217 * z;
    const Y = -0.028369706963208136 * x + 1.0099954580058226 * y + 0.021041398966943008 * z;
    const Z = 0.012314001688319899 * x - 0.020507696433477912 * y + 1.3303659366080753 * z;
    const l = Math.cbrt(0.8189330101 * X + 0.3618667424 * Y - 0.1288597137 * Z);
    const m = Math.cbrt(0.0329845436 * X + 0.9293118715 * Y + 0.0361456387 * Z);
    const s = Math.cbrt(0.0482003018 * X + 0.2643662691 * Y + 0.633851707 * Z);
    return {
        L: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
        a: 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
        b: 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
    };
}

/** sRGB to OKLab (Björn Ottosson's matrices). */
function toOklab({ r, g, b }: Rgba): Oklab {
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
 * The darkest a text colour may be, in OKLab lightness.
 *
 * Paired with {@link BACKGROUND_CEILING} below so that the worst pair this can produce — the darkest
 * allowed text on the lightest allowed background — still reads at about 4.9:1, past the WCAG
 * body-text threshold of 4.5.
 */
const TEXT_FLOOR = 0.8;

/**
 * Where a background and a border land, in OKLab lightness.
 *
 * **A sender's white lands on the reader's own page colour**, the theme's `--background`
 * ({@link AdaptOptions.surface}). A straight flip sends it to `L = 0`, a black rectangle cut out of
 * the window; this used to slide it onto a fixed `#242424` instead, Outlook's message surface — which
 * is not this app's surface. The dark theme's page is a blue-black about half as light, so every
 * mail that painted itself white came out as a lighter grey panel inside the page, which is exactly
 * what the reader saw and could not account for. Anchored to the theme, white is the page, and what
 * is lighter than the page is what the sender drew lighter than white — cards, stripes, rules.
 *
 * The slide is `surface + (1 − L)`, which keeps the **differences** between light tones at full size
 * instead of compressing them: white and the `#F1F1F1` of a zebra-striped table are 0.055 apart before
 * and 0.055 apart after, so the stripes are still stripes. Only once a colour is dark enough to reach
 * the top of the band does the scale flatten, which costs nothing — those are mid tones, and a mail
 * has few. The page's own tint is carried at white and fades out across the band, so a near-white
 * is the page and a tint keeps its hue.
 *
 * Borders sit in a band of their own, above the background band, and — unlike a background — a border
 * is moved *whatever* it started as. A border's whole job is to divide, and on a dark page both ends
 * of the scale fail at it: the black rule a plain HTML mail draws its tables with disappears into the
 * surface, and a white one is a glare. Landing every border between 0.36 and 0.56 keeps a hairline a
 * hairline against any background this produces. Dark Reader reaches the same conclusion and states it
 * plainly — `scale(l, 0, 1, 0.5, 0.2)`, a mid-tone whatever came in, "unlike backgrounds and text,
 * which preserve relative contrast".
 */
const BACKGROUND = { band: 0.14, damp: 0.75 };
/**
 * No background lands lighter than this, whatever the theme's page is: it is the half of the pairing
 * with {@link TEXT_FLOOR} that keeps the worst pair readable.
 */
const BACKGROUND_CEILING = 0.4;
const BORDER = { floor: 0.36, ceiling: 0.56, damp: 0.85 };

/**
 * The surface when no theme says otherwise — a neutral dark grey at `L = 0.26`, which is where this
 * slid white before it read the theme, and what a caller with no theme to hand still gets.
 */
const NEUTRAL_SURFACE: Oklab = { L: 0.26, a: 0, b: 0 };

/**
 * The colour a dark reader should see in place of `colour`, or `undefined` when it is fine as it is.
 *
 * - **Text** darker than the floor is flipped (`1 − L`) and lifted to at least the floor; text that
 *   is already light stays — a white headline on a blue banner is correct in both themes.
 * - **Backgrounds** lighter than the top of the band slide down onto it, white landing on `surface`;
 *   one that is already dark stays, because it was already right for a dark page. Colour is kept but
 *   damped a little, because a saturated tint that was pleasant at L=0.95 is garish at 0.3.
 * - **Borders** are moved either way, into a band above the backgrounds': a divider is the one thing
 *   that has to be seen against whatever is on both sides of it.
 * - A fully transparent colour is never touched: it paints nothing, and giving it a value would paint.
 */
export function adaptColour(colour: Rgba, role: ColourRole, surface: Oklab = NEUTRAL_SURFACE): Rgba | undefined {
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
    if (role === "border") {
        const { floor, ceiling, damp } = BORDER;
        return fromOklab(Math.min(ceiling, floor + (1 - L)), a * damp, b * damp, colour.a);
    }
    const { band, damp } = BACKGROUND;
    const top = Math.min(BACKGROUND_CEILING, surface.L + band);
    if (L <= top) {
        return undefined;
    }
    // How far into the band this lands: 0 at white, which is the page exactly, 1 at the top.
    const into = Math.min(1, (1 - L) / band);
    return fromOklab(
        Math.min(top, surface.L + (1 - L)),
        a * damp + surface.a * (1 - into),
        b * damp + surface.b * (1 - into),
        colour.a
    );
}

/** A colour as CSS: `rgb(…)` when opaque, `rgba(…)` with the alpha to three places otherwise. */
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
 * What {@link adaptDocument} overwrote: each inline value it replaced, so {@link undoAdaptation} can
 * put the mail back exactly as the sender wrote it.
 */
export type Adaptation = { element: HTMLElement; property: string; value: string; priority: string }[];

/** What a mail is and how to leave part of it alone. See {@link adaptDocument}. */
export interface AdaptOptions {
    /**
     * A selector for subtrees nobody can see, which are skipped. The folded quote of a long thread is
     * nearly all of the document and all of it is hidden, and reading a computed style is what makes a
     * browser style an element it was not otherwise going to style at all: a forty-message Outlook
     * thread spent 29 ms of its 41 adapting mail nobody had unfolded.
     */
    except?: string;
    /** Where to write down what was overwritten, for {@link undoAdaptation}. */
    record?: Adaptation;
    /** The reader's page colour, which a sender's white becomes ({@link parseThemeColour}). */
    surface?: Oklab;
}

/**
 * Adapts every element of a rendered mail in place. Returns how many colours it changed.
 *
 * **The page itself is in the walk, and used not to be.** This read `body.querySelectorAll("*")`,
 * which is everything *inside* the body and not the body — so a mail whose stylesheet says
 * `body { background: #FFFFFF; color: #000000 }`, which is how a generated mail states its
 * assumptions, kept a white page while every element on it had its text flipped to white. The result
 * was white on white: a mail that looked like it had lost its contents, with only the coloured
 * fragments (a link, a green "ja") still visible. `documentElement` is here for the same reason one
 * step up, and costs nothing when it paints nothing.
 *
 * Computed values are all read **before** any is written: a write invalidates style, and reading
 * after one forces a recalculation per element — a newsletter of two thousand cells went from one
 * layout to two thousand of them.
 */
export function adaptDocument(document: Document, options: AdaptOptions = {}): number {
    const view = document.defaultView;
    if (!view) {
        return 0;
    }
    const writes: [HTMLElement, string, string][] = [];
    const page = [document.documentElement, document.body].filter((element) => element !== null);
    const { except, record, surface } = options;
    const elements = document.body.querySelectorAll<HTMLElement>(except ? `:not(${except}, ${except} *)` : "*");
    for (const element of [...page, ...Array.from(elements)]) {
        if (UNTOUCHED.has(element.tagName.toUpperCase()) || !("style" in element)) {
            continue;
        }
        const computed = view.getComputedStyle(element);
        for (const [property, role] of PROPERTIES) {
            if (role === "border" && computed.getPropertyValue(property.replace("-color", "-style")) === "none") {
                continue;
            }
            const parsed = parseComputedColour(computed.getPropertyValue(property));
            const adapted = parsed ? adaptColour(parsed, role, surface) : undefined;
            if (adapted) {
                writes.push([element, property, formatColour(adapted)]);
            }
        }
    }
    for (const [element, property, value] of writes) {
        record?.push({
            element,
            property,
            value: element.style.getPropertyValue(property),
            priority: element.style.getPropertyPriority(property)
        });
        element.style.setProperty(property, value, "important");
    }
    return writes.length;
}

/**
 * Puts back what {@link adaptDocument} overwrote, newest first, and empties the record.
 *
 * Adapting part of a mail and then the rest is not the same as adapting it once: a border drawn in
 * `currentColor` inherits the text colour, and after the first pass that colour is already the adapted
 * one, so the border would be moved twice. Taking the first pass back and adapting the whole document
 * again is the one way to end up exactly where adapting it all at once would have.
 */
export function undoAdaptation(record: Adaptation): void {
    for (const { element, property, value, priority } of record.reverse()) {
        if (value) {
            element.style.setProperty(property, value, priority);
        } else {
            element.style.removeProperty(property);
        }
    }
    record.length = 0;
}
