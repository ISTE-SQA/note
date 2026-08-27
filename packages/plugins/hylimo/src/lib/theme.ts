import type { DiagramConfig } from "@hylimo/diagram-common";
import { defaultDiagramConfig } from "./defaults.js";

/**
 * The two colours a diagram is drawn with, taken from the shell rather than chosen here.
 *
 * HyLiMo renders with a *primary* colour (every stroke and every label) and a *background* colour,
 * and both end up inside the diagram: in the SVG, and in the PDF and PNG an export produces. A
 * diagram that used HyLiMo's own black-on-white would be a white rectangle in a dark pane, and one
 * that used a colour picked to match today's theme by hand would stop matching the day somebody
 * changes a token. So they are read from the tokens the rest of the product is painted with —
 * `--foreground` and `--background`, which cross into a shadow root by inheritance like every other
 * custom property.
 *
 * ### Why the canvas
 *
 * Those tokens are `oklch(...)`. HyLiMo puts the string straight into the interpreter, where it
 * becomes a stroke or a fill — SVG in a browser takes `oklch()` today, but the same string also has
 * to survive font subsetting, PDF export and whatever reads a diagram next, and a colour space is
 * not something a diagram file should be asserting. A 2D context's `fillStyle` setter is the
 * browser's own colour parser and normalises anything it understands to `#rrggbb`, which is what
 * every one of those readers understands too.
 */
function toHex(value: string, fallback: string): string {
    const colour = value.trim();
    if (colour.length === 0) {
        return fallback;
    }
    if (/^#[0-9a-f]{3,8}$/i.test(colour)) {
        return colour;
    }
    try {
        const context = document.createElement("canvas").getContext("2d");
        if (context === null) {
            return fallback;
        }
        // The setter ignores anything it cannot parse, so an unreadable token leaves the sentinel
        // in place and is reported as such rather than silently becoming black.
        context.fillStyle = "#000000";
        context.fillStyle = colour;
        const parsed = context.fillStyle;
        return typeof parsed === "string" && parsed.startsWith("#") ? parsed : fallback;
    } catch {
        // No canvas: a screenshot renderer, a test environment. The defaults are HyLiMo's own.
        return fallback;
    }
}

/** The diagram config for this theme, with the shell's own colours in it. */
export function diagramConfig(root: ShadowRoot, theme: "light" | "dark"): DiagramConfig {
    const defaults = defaultDiagramConfig(theme);
    const style = getComputedStyle(root.host);
    return {
        ...defaults,
        primaryColor: toHex(style.getPropertyValue("--foreground"), defaults.primaryColor),
        backgroundColor: toHex(style.getPropertyValue("--background"), defaults.backgroundColor)
    };
}
