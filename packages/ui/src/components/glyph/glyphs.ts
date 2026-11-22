/**
 * The line glyphs more than one plugin draws, by name: a 24-unit path stroked in the current colour.
 * `join` is whether the path is drawn with round joins; the ones without are separate strokes, which
 * have no joins to round.
 */
export const glyphs = {
    back: { d: "M19 12H5m7-7-7 7 7 7", join: true },
    close: { d: "M18 6 6 18M6 6l12 12", join: false },
    "open-in-tab": { d: "M14 3h7v7M21 3l-9 9M19 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h5", join: true },
    pencil: { d: "M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z", join: true },
    plus: { d: "M12 5v14M5 12h14", join: false },
    refresh: { d: "M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6", join: true },
    speech: { d: "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z", join: true }
} as const;

/** One of {@link glyphs}. */
export type GlyphName = keyof typeof glyphs;

/**
 * Classes for a button whose glyph spins while it carries `data-busy` — a "check now" that is
 * checking — and holds still under reduced motion.
 *
 * Here rather than in each plugin because mail and the wiki had it twice over: first as the same six
 * lines of stylesheet under different names, then as the same three utilities. Beside the glyphs,
 * under `components/`, because that is what the shared sheet compiles; a class string anywhere else
 * in this package would reach no stylesheet at all.
 */
export const SPIN_WHEN_BUSY = "data-[busy]:[&_svg]:animate-spin motion-reduce:[&_svg]:animate-none";
