import type { InlineFormat, TimestampFormat } from "@note/editor-model";
import type { LineBlock } from "./block-format.js";

/**
 * What the phone's keyboard toolbar and an editor say to each other (`keyboard-tools.ts`), apart from
 * the editor itself so the shell can import it without CodeMirror coming along.
 */

export type { LineBlock, TimestampFormat };

export const KEYBOARD_TARGET_EVENT = "note-keyboard-target";

/**
 * The buttons, in the bar's order. `format` swaps the bar's contents for the formatting buttons and
 * keeps the keyboard; `emoji`, `mention`, `embed`, `table` and `time` open panels in the keyboard's
 * place; the rest act at once.
 */
export type KeyboardTool = "format" | "emoji" | "mention" | "embed" | "table" | "attach" | "time";

/** What the caret is in, for the formatting buttons to light. */
export interface KeyboardFormats {
    inline: InlineFormat[];
    block: LineBlock | undefined;
}

/** An emoji drawn from a picture rather than a character — a chat server's custom emoji. */
export interface PictureEmoji {
    /** The shortcode name, without colons, as {@link KeyboardTarget.emoji} takes it. */
    name: string;
    /** Same-origin, like every image a plugin may show. */
    src: string;
    /** Other names that draw it, for ranking a match on one of them below a match on the name. */
    aliases?: string[];
}

export interface KeyboardTarget {
    readonly tools: readonly KeyboardTool[];
    /** The editor's element: a press inside it is a press on the text, not somewhere else. */
    readonly element: HTMLElement;
    focused(): boolean;
    focus(): void;
    /** Takes the focus away, which is what puts the keyboard away for a panel to take its place. */
    blur(): void;
    /**
     * While a panel stands in for the keyboard: a tap in the text moves the caret — and takes the
     * focus — without the system keyboard coming up (`inputmode="none"`), so the panel stays and
     * what it inserts goes where the tap put the caret. Optional: an editor bundled before it has
     * none, and a tap in its text brings the keyboard back instead.
     */
    quiet?(on: boolean): void;
    formats(): KeyboardFormats;
    /** Called after every change to the text or the selection. Returns the way to stop. */
    subscribe(listener: () => void): () => void;
    inline(format: InlineFormat): void;
    link(): void;
    block(block: LineBlock): void;
    codeBlock(): void;
    divider(): void;
    indent(): void;
    outdent(): void;
    /** By shortcode name, without colons — the shortcode is the document's source (`emoji.ts`). */
    emoji(name: string): void;
    /**
     * The host's own emoji matching `query`, best first; all of them for an empty one. Optional: an
     * editor bundled before it has none, and a host without any returns nothing.
     */
    pictureEmoji?(query: string): PictureEmoji[];
    /** Who can be mentioned here, best first for what has been typed of them (`matchMentions`). */
    people(query: string): { username: string; name: string }[];
    /** Writes `@username `, as picking from the completion menu does. */
    mention(username: string): void;
    /** A table of this size where the caret is; without one, the default the slash menu makes. */
    table(size?: { rows: number; columns: number }): void;
    attach(): void;
    /** Writes a `<t:…>` for this moment, as the picker at the caret does, and gives the editor the focus back. */
    timestamp(time: number, format: TimestampFormat): void;
    embed(containerId: string, mode: "embed" | "link"): void;
}
