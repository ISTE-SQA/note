export { default as EmojiGrid } from "./EmojiGrid.vue";

/** One emoji in an {@link EmojiGrid}: what is picked, what is drawn, and what it is called. */
export interface GridEmoji {
    /** What `pick` hands back — a document's shortcode name, RocketChat's `:name:`. */
    key: string;
    char: string;
    /** For screen readers, and drawn in place of the character when `named` is set. */
    label: string;
    /** This machine has no glyph for it: the name is drawn instead (RocketChat's `canDrawEmoji`). */
    named?: boolean;
    /**
     * A picture to draw instead of the character — a chat server's custom emoji, which has no
     * character at all. Same-origin, like every image a plugin may show.
     */
    src?: string;
}

export interface GridSection {
    /** A heading over the section; none for a search's results. */
    title?: string;
    emoji: GridEmoji[];
}
