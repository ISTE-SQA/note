import { adaptColour, declaresDarkSupport, formatColour, parseComputedColour } from "../src/lib/dark";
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

function adapt(value: string, role: "text" | "background" | "border"): string | undefined {
    const adapted = adaptColour(parseComputedColour(value)!, role);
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

    it("puts a white page on a surface rather than in a hole", () => {
        // The complaint this answers: a straight flip sends white to black, which reads as a rectangle
        // cut out of the window. A dark theme's paper is a dark grey — Outlook's is about #262626.
        const paper = parseComputedColour(adapt("rgb(255, 255, 255)", "background")!)!;
        expect(paper.r).toBeGreaterThan(24);
        expect(paper.r).toBeLessThan(56);
    });

    it("keeps light tones apart, so a zebra-striped table still has stripes", () => {
        // #FFFFFF and #F1F1F1 are one step apart in a generated mail's table. Compressing the light
        // end into a narrow band would land them on the same grey and flatten the table.
        const white = parseComputedColour(adapt("rgb(255, 255, 255)", "background")!)!;
        const offWhite = parseComputedColour(adapt("rgb(241, 241, 241)", "background")!)!;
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
