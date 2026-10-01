import type { InlineFormat } from "@note/editor-model";
import type { LineBlock } from "./block-format.js";

/**
 * What the phone's keyboard toolbar and an editor say to each other (`keyboard-tools.ts`), apart from
 * the editor itself so the shell can import it without CodeMirror coming along.
 */

export type { LineBlock };

export const KEYBOARD_TARGET_EVENT = "note-keyboard-target";

/**
 * The buttons, in the bar's order. `format` swaps the bar's contents for the formatting buttons and
 * keeps the keyboard; `emoji` and `embed` open panels in the keyboard's place; the rest act at once.
 */
export type KeyboardTool = "format" | "emoji" | "mention" | "embed" | "table" | "attach" | "time";

/** What the caret is in, for the formatting buttons to light. */
export interface KeyboardFormats {
    inline: InlineFormat[];
    block: LineBlock | undefined;
}

export interface KeyboardTarget {
    readonly tools: readonly KeyboardTool[];
    /** The editor's element: a press inside it is a press on the text, not somewhere else. */
    readonly element: HTMLElement;
    focused(): boolean;
    focus(): void;
    /** Takes the focus away, which is what puts the keyboard away for a panel to take its place. */
    blur(): void;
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
    mention(): void;
    table(): void;
    attach(): void;
    time(): void;
    embed(containerId: string, mode: "embed" | "link"): void;
}
