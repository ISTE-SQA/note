import { EditorSelection, type Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { activeFormats, toggleFormat, type InlineFormat } from "@note/editor-model";
import { selectedEmbed } from "./embed-select.js";
import { showIcon, type IconName } from "./icons.js";
import { touchTracker, touchedLast } from "./touch.js";

/**
 * The bar that appears over a selection: bold, italic, strikethrough, code, link (§7.1).
 *
 * What it does is not "insert markers" — that is `toggleFormat` in `@note/editor-model`, which parses
 * the source and knows how to split a span the selection sits inside, absorb spans the selection
 * contains, and keep the whitespace at the edges outside the markers. The bar is the part that has to
 * exist in the editor: where the selection is on screen, and not stealing it when clicked.
 *
 * It is plain DOM inside the editor's own element rather than a CodeMirror tooltip, because a tooltip
 * is positioned against a *position* and this belongs over a *range* — and because the range is what
 * decides whether it should be there at all.
 *
 * **A finger's selection gets the system's toolbar instead** (2026-09-25). On a phone the bar sat on
 * top of the toolbar Android draws for every selection, and was the less useful of the two — no copy,
 * no paste, no share. So the bar stands aside for a touch (`touch.ts`), and the Android app puts the
 * same actions *into* the system's toolbar: the editor tells it whether a formattable selection has
 * the focus (`note.selectionFormats`), it adds Bold, Italic and the rest to the menu while one does, and
 * a tap comes back through `note.onFormat`. A phone's browser has no such door, so there a selection
 * is formatted by typing the markers, as it always could be.
 */

interface Action {
    icon: IconName;
    label: string;
    format?: InlineFormat;
    /** For the one action that is not a format: a link is a wrap with a place to type the target. */
    run?: (view: EditorView) => void;
}

/** Between the bar and the line it is about. */
const GAP = 8;

const ACTIONS: Action[] = [
    { icon: "bold", label: "Bold", format: "strong" },
    { icon: "italic", label: "Italic", format: "emphasis" },
    { icon: "strikethrough", label: "Strikethrough", format: "strikethrough" },
    { icon: "code", label: "Code", format: "code" },
    { icon: "link", label: "Link", run: link }
];

/** Wraps the selection as a link and leaves the caret in the empty target, ready to paste a URL. */
export function link(view: EditorView): void {
    const range = view.state.selection.main;
    const text = view.state.sliceDoc(range.from, range.to);
    const insert = `[${text}]()`;
    view.dispatch({
        changes: { from: range.from, to: range.to, insert },
        selection: EditorSelection.cursor(range.from + insert.length - 1),
        userEvent: "input.format.link"
    });
    view.focus();
}

/**
 * The Android app's half of the system toolbar (see above). Absent in a browser and on the desktop,
 * and in an app older than it — each of which simply has no formatting entries in its toolbar.
 */
interface NativeSelection {
    /** `owner` is this copy of the module: every plugin bundles its own, and each reports for itself. */
    selectionFormats?(formattable: boolean, owner: object): void;
    onFormat?(listener: (format: string) => void): () => void;
}

const native = (globalThis as { note?: NativeSelection }).note;

/** The editor that has the focus, which is the one a tap in the system toolbar is about. */
let focused: EditorView | undefined;
let reported = false;
const owner = {};

function report(formattable: boolean): void {
    if (formattable !== reported) {
        reported = formattable;
        native?.selectionFormats?.(formattable, owner);
    }
}

let listening = false;

function listen(): void {
    if (listening || !native?.onFormat) {
        return;
    }
    listening = true;
    native.onFormat((name) => {
        const view = focused;
        const action = ACTIONS.find((candidate) => (candidate.format ?? candidate.icon) === name);
        if (!view || !action) {
            return;
        }
        if (action.format) {
            applyFormat(view, action.format);
        } else {
            action.run?.(view);
        }
    });
}

/**
 * Toggles an inline format over the main selection as one transaction, and keeps the same text selected
 * afterwards so formats can be stacked.
 */
export function applyFormat(view: EditorView, format: InlineFormat): void {
    const range = view.state.selection.main;
    const edit = toggleFormat(view.state.doc.toString(), range.from, range.to, format);
    view.dispatch({
        changes: { from: edit.from, to: edit.to, insert: edit.insert },
        selection: EditorSelection.range(edit.select.from, edit.select.to),
        userEvent: "input.format"
    });
    view.focus();
}

class FormatBar {
    private readonly bar: HTMLElement;
    private readonly buttons = new Map<Action, HTMLButtonElement>();

    constructor(private readonly view: EditorView) {
        listen();
        this.bar = document.createElement("div");
        this.bar.className = "cm-note-format-bar";
        this.bar.setAttribute("role", "toolbar");
        this.bar.setAttribute("aria-label", "Formatting");
        this.bar.hidden = true;

        for (const action of ACTIONS) {
            const button = document.createElement("button");
            button.type = "button";
            button.className = "cm-note-format-button";
            // The editor keeps its selection: a `mousedown` inside the bar would otherwise blur the
            // content and collapse the very range the button is about to act on.
            button.addEventListener("mousedown", (event) => event.preventDefault());
            button.addEventListener("click", (event) => {
                event.preventDefault();
                if (action.format) {
                    applyFormat(this.view, action.format);
                } else {
                    action.run?.(this.view);
                }
            });
            showIcon(button, action.icon, action.label);
            this.buttons.set(action, button);
            this.bar.appendChild(button);
        }

        view.dom.appendChild(this.bar);
        this.render();
    }

    update(update: ViewUpdate): void {
        if (update.selectionSet || update.docChanged || update.geometryChanged || update.focusChanged) {
            this.render();
        }
    }

    destroy(): void {
        this.bar.remove();
        if (focused === this.view) {
            focused = undefined;
            report(false);
        }
    }

    private render(): void {
        const { state } = this.view;
        const range = state.selection.main;
        // Not over a selected embed. There is a range there, but it is a card rather than a sentence,
        // and every button on this bar would wrap `!embed[…]` in markers that stop it being an embed
        // at all — bolding a container is not a thing, and the source it would edit is not text
        // anybody typed. See `embed-select.ts`.
        const formattable = !state.readOnly && !range.empty && this.view.hasFocus && !selectedEmbed(state);
        if (this.view.hasFocus) {
            focused = this.view;
            report(formattable);
        } else if (focused === this.view) {
            focused = undefined;
            report(false);
        }
        const wanted = formattable && !touchedLast(this.view);
        this.bar.hidden = !wanted;
        if (!wanted) {
            return;
        }

        const active = new Set(activeFormats(state.doc.toString(), range.from, range.to));
        for (const [action, button] of this.buttons) {
            const on = action.format !== undefined && active.has(action.format);
            button.classList.toggle("cm-note-format-on", on);
            button.setAttribute("aria-pressed", String(on));
        }

        this.place();
    }

    /**
     * Where the bar goes, measured through `requestMeasure`.
     *
     * Not inline in `update`: CodeMirror refuses to read the layout in the middle of one — the DOM it
     * would measure is the DOM it is halfway through writing — and `coordsAtPos` throws rather than
     * returning something stale, which took the whole plugin down with it. The read/write pair is the
     * escape hatch provided for exactly this, and it also means the bar is positioned once per frame
     * rather than once per keystroke.
     *
     * **Viewport coordinates, and the bar is `fixed`.** It used to be positioned inside the editor's
     * own element, which is fine for a page and wrong for a *box*: the chat composer is one line at the
     * bottom of the window, so "above" never fitted inside it, the bar flipped below, and below the
     * lowest line on the screen is off the screen. Measured, with a selection in a room's composer: the
     * bar drawn at 984–1020 in a window 1000 tall. Fixed lets it float over the transcript instead,
     * which is where every chat client puts it, and it is genuinely fixed in here — a plugin's shadow
     * root inside a pane, with no transformed ancestor to turn it back into an absolute box (checked).
     */
    private place(): void {
        this.view.requestMeasure({
            read: () => {
                const range = this.view.state.selection.main;
                // Against the *start* of the selection, so the bar does not wander to wherever a drag
                // happened to end.
                const anchor = this.view.coordsAtPos(Math.min(range.from, range.to));
                return anchor ? { anchor, frame: this.view.dom.getBoundingClientRect() } : null;
            },
            write: (measured) => {
                if (!measured || this.bar.hidden) {
                    return;
                }
                const { anchor, frame } = measured;
                const { height, width, floor, ceiling } = barRoom(this.view, this.bar, frame, 160);

                const above = anchor.top - height - GAP;
                const below = anchor.bottom + GAP;
                // Above, and inside the editor — the ordinary case, and the one that keeps the bar
                // off the shell's own chrome above a page.
                // Otherwise below, while below is still inside both the editor and the window: a
                // selection on the first line of a document has nothing above it but a tab strip.
                // Otherwise above regardless of the editor, which is the composer: a box one line tall
                // has no inside to be above in, and the only room is over the conversation.
                const top =
                    above >= frame.top
                        ? above
                        : below + height <= Math.min(frame.bottom, floor) - 4
                          ? below
                          : Math.max(4, above);
                this.bar.style.top = `${top}px`;
                this.bar.style.left = `${Math.max(4, Math.min(anchor.left - 8, ceiling - width - 4))}px`;
            }
        });
    }
}

/** A floating bar's size, and the window's bottom (`floor`) and right edge (`ceiling`) it must stay inside. */
export interface BarRoom {
    height: number;
    width: number;
    floor: number;
    ceiling: number;
}

/**
 * Measures `bar` — `32` tall and `fallbackWidth` wide while it has no layout — and the window it floats
 * in, falling back to the editor's `frame` when there is no window.
 */
export function barRoom(view: EditorView, bar: HTMLElement, frame: DOMRect, fallbackWidth: number): BarRoom {
    const height = bar.offsetHeight || 32;
    const width = bar.offsetWidth || fallbackWidth;
    const viewport = view.dom.ownerDocument.defaultView;
    const floor = viewport?.innerHeight ?? frame.bottom;
    const ceiling = viewport?.innerWidth ?? frame.right;
    return { height, width, floor, ceiling };
}

/** The floating format bar over a mouse selection; it stands aside for a touch selection (`touch.ts`). */
export function formatBar(): Extension {
    return [touchTracker, ViewPlugin.fromClass(FormatBar)];
}
