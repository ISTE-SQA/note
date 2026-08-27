import type { DiagramConfig } from "@hylimo/diagram-common";
import type { EditorConfig, SharedSettings } from "@hylimo/diagram-protocol";

/**
 * The settings a diagram is rendered and edited with, before anybody has changed anything.
 *
 * Shared by the worker (which needs a config to construct a server at all) and the page (which
 * replaces it with the real one as soon as it knows the theme), so the two cannot disagree about
 * what "default" means.
 */

/**
 * How far a graphical edit rounds.
 *
 * These are HyLiMo's own defaults, and they are not cosmetic: the numbers a drag writes into the
 * *source* are rounded to them, so they decide whether a document that somebody dragged a box in
 * still reads like something a person wrote. Whole units for positions and sizes, thousandths for
 * the parametric positions along a line, where a whole unit would be the whole line.
 */
export const defaultSharedSettings: SharedSettings = {
    translationPrecision: 1,
    resizePrecision: 1,
    linePointPosPrecision: 0.001,
    linePointDistancePrecision: 0.1,
    axisAlignedPosPrecision: 0.001,
    rotationPrecision: 1
};

/** The graphical editor's own state: the toolbox open, snapping on, the grid drawn. */
export const defaultEditorConfig: EditorConfig = {
    toolboxEnabled: true,
    snappingEnabled: true,
    gridEnabled: true
};

/**
 * `enableExternalFonts` is **false**, and this is a security setting rather than a preference.
 *
 * A diagram may name a font by URL. Loading it would be plugin code fetching from an origin that is
 * not this one, which `connect-src 'self'` forbids (Note.md D4) — so the request would fail anyway,
 * but it would fail per diagram, silently, and look like a bug in the diagram. Off means the fonts
 * that ship inside `@hylimo/fonts` as data URIs, which need no network at all.
 */
export function defaultDiagramConfig(theme: "light" | "dark"): DiagramConfig {
    return {
        theme,
        primaryColor: theme === "dark" ? "#ffffff" : "#000000",
        backgroundColor: theme === "dark" ? "#1e1e1e" : "#ffffff",
        enableFontSubsetting: true,
        enableExternalFonts: false
    };
}
