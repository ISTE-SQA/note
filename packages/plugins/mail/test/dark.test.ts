import { adaptColour, declaresDarkSupport, formatColour, parseComputedColour, parseThemeColour } from "../src/lib/dark";
import { describe, expect, it } from "vitest";

/**
 * Adapting a sender's colours to a dark reader. The rule is about direction: light backgrounds go dark,
 * dark text goes light, and anything already right for a dark page is left exactly as it was.
 */

/** Relative luminance, for asserting "lighter"/"darker" without depending on the exact OKLab numbers. */
function luminance(value: string): number {
    const colour = parseComputedColour(value)!;
    const linear = [colour.r, colour.g, colour.b].map((channel) => {
        const c = channel / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
}

/** The dark theme's `--background` (`packages/client/src/index.css`), which is `#030712`. */
const PAGE = parseThemeColour("oklch(0.13 0.028 261.692)")!;

function adapt(value: string, role: "text" | "background" | "border", surface = PAGE): string | undefined {
    const adapted = adaptColour(parseComputedColour(value)!, role, surface);
    return adapted ? formatColour(adapted) : undefined;
}

function contrast(foreground: string, background: string): number {
    const [light, dark] = [luminance(foreground), luminance(background)].sort((l, r) => r - l);
    return (light! + 0.05) / (dark! + 0.05);
}

describe("reading a computed colour", () => {
    it("reads rgb and rgba, with a comma or a slash before alpha", () => {
        expect(parseComputedColour("rgb(12, 34, 56)")).toEqual({ r: 12, g: 34, b: 56, a: 1 });
        expect(parseComputedColour("rgba(0, 0, 0, 0)")).toEqual({ r: 0, g: 0, b: 0, a: 0 });
        expect(parseComputedColour("rgb(1 2 3 / 50%)")).toEqual({ r: 1, g: 2, b: 3, a: 0.5 });
        expect(parseComputedColour("transparent")).toBeUndefined();
    });
});

describe("adapting a colour for a dark reader", () => {
    it("turns a white background dark and dark text light", () => {
        expect(luminance(adapt("rgb(255, 255, 255)", "background")!)).toBeLessThan(0.1);
        // OKLab lightness 0.8, the text floor, is a relative luminance of about a half.
        expect(luminance(adapt("rgb(51, 51, 51)", "text")!)).toBeGreaterThan(0.3);
    });

    it("puts a white page on the reader's own page colour, not on a grey panel", () => {
        // The complaint this answers: a sender's white came out as #242424 — Outlook's surface — inside
        // a page that is #030712, a lighter grey rectangle nobody asked for.
        expect(adapt("rgb(255, 255, 255)", "background")).toBe("rgb(3, 7, 18)");
    });

    it("puts it on a dark grey rather than in a hole when there is no theme to go by", () => {
        // A straight flip sends white to black, which reads as a rectangle cut out of the window.
        const paper = parseComputedColour(formatColour(adaptColour({ r: 255, g: 255, b: 255, a: 1 }, "background")!))!;
        expect(paper.r).toBeGreaterThan(24);
        expect(paper.r).toBeLessThan(56);
    });

    it("keeps light tones apart, so a zebra-striped table still has stripes", () => {
        // #FFFFFF and #F1F1F1 are one step apart in a generated mail's table. Compressing the light
        // end into a narrow band would land them on the same grey and flatten the table.
        const white = parseComputedColour(adapt("rgb(255, 255, 255)", "background")!)!;
        const offWhite = parseComputedColour(adapt("rgb(241, 241, 241)", "background")!)!;
        expect(luminance(formatColour(offWhite))).toBeGreaterThan(luminance(formatColour(white)) * 1.5);
        expect(offWhite.r - white.r).toBeGreaterThanOrEqual(8);
    });

    it("keeps a border visible against the surface it divides", () => {
        // A plain HTML mail rules its table in black on white; both have to survive the flip.
        const rule = luminance(adapt("rgb(0, 0, 0)", "border")!);
        expect(rule).toBeGreaterThan(luminance(adapt("rgb(255, 255, 255)", "background")!));
    });

    it("leaves what is already right on a dark page alone", () => {
        // White text on a brand banner, a dark background, a transparent one.
        expect(adapt("rgb(255, 255, 255)", "text")).toBeUndefined();
        expect(adapt("rgb(20, 20, 30)", "background")).toBeUndefined();
        expect(adapt("rgba(255, 255, 255, 0)", "background")).toBeUndefined();
    });

    it("keeps the hue: a pale blue card becomes a dark blue one, not a grey one", () => {
        const adapted = parseComputedColour(adapt("rgb(220, 235, 255)", "background")!)!;
        expect(adapted.b).toBeGreaterThan(adapted.r);
    });

    it("leaves the worst pair it can produce readable", () => {
        // The darkest text allowed on the lightest background allowed.
        const text = adapt("rgb(100, 100, 100)", "text")!;
        const background = adapt("rgb(170, 170, 170)", "background")!;
        expect(contrast(text, background)).toBeGreaterThanOrEqual(4.5);
    });

    it("keeps a colour's transparency", () => {
        expect(parseComputedColour(adapt("rgba(255, 255, 255, 0.5)", "background")!)!.a).toBe(0.5);
    });
});

describe("reading the theme's page colour", () => {
    it("reads oklch, which is how the tokens are written, and the hex and rgb of the fallbacks", () => {
        const page = parseThemeColour("oklch(0.13 0.028 261.692)")!;
        expect(page.L).toBeCloseTo(0.13, 5);
        expect(Math.hypot(page.a, page.b)).toBeCloseTo(0.028, 5);
        expect(parseThemeColour("oklch(13% 7% 261.692 / 1)")!.L).toBeCloseTo(0.13, 5);
        expect(parseThemeColour("#101010")!.L).toBeCloseTo(parseThemeColour("rgb(16, 16, 16)")!.L, 5);
        expect(parseThemeColour("#fff")!.L).toBeCloseTo(1, 3);
        expect(parseThemeColour("var(--nope)")).toBeUndefined();
    });

    it("reads the lab() the production build turns the tokens into", () => {
        // What `getComputedStyle` returns for `--background` in the app: lightningcss rewrites the
        // oklch() token as #030712 plus this lab(). Unread, the surface fell back to #242424, and a
        // sender's white became a grey panel in the page.
        const built = parseThemeColour("lab(1.90334% .278696 -5.48866)")!;
        expect(built.L).toBeCloseTo(PAGE.L, 3);
        expect(built.a).toBeCloseTo(PAGE.a, 3);
        expect(built.b).toBeCloseTo(PAGE.b, 3);
        expect(formatColour(adaptColour({ r: 255, g: 255, b: 255, a: 1 }, "background", built)!)).toBe(
            formatColour(adaptColour({ r: 255, g: 255, b: 255, a: 1 }, "background", PAGE)!)
        );
        expect(parseThemeColour("lab(100% 0 0)")!.L).toBeCloseTo(1, 3);
    });

    it("reads every notation of one colour as that colour", () => {
        // `oklch(0.623 0.214 259.815)` and the lab() lightningcss writes for it, as the other forms.
        const written = parseThemeColour("oklch(0.623 0.214 259.815)")!;
        for (const other of [
            "lab(54.1736% 13.3369 -74.6839)",
            "lch(54.1736 75.8654 280.125)",
            "lch(54.1736% 50.577% 280.125deg / 1)",
            "oklab(0.623 -0.03784 -0.21063)",
            "oklab(62.3% -9.46% -52.6575% / 0.5)"
        ]) {
            const parsed = parseThemeColour(other)!;
            expect(parsed.L, other).toBeCloseTo(written.L, 3);
            expect(parsed.a, other).toBeCloseTo(written.a, 3);
            expect(parsed.b, other).toBeCloseTo(written.b, 3);
        }
        expect(parseThemeColour("lab(1% 2)")).toBeUndefined();
        expect(parseThemeColour("lab(a b c)")).toBeUndefined();
    });
});

describe("a mail that styled itself for dark", () => {
    it("is recognised by its media query or its color-scheme", () => {
        expect(declaresDarkSupport("<style>@media (prefers-color-scheme: dark) { body { color: #fff } }</style>")).toBe(
            true
        );
        expect(declaresDarkSupport('<meta name="color-scheme" content="light dark">')).toBe(false);
        expect(declaresDarkSupport("<style>:root { color-scheme: light dark; }</style>")).toBe(true);
        expect(declaresDarkSupport('<div style="color:#333">plain</div>')).toBe(false);
    });
});
