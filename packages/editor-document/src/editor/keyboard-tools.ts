import { indentLess, indentMore } from "@codemirror/commands";
import { Facet, type Extension } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { activeFormats, timestampMarkup } from "@note/editor-model";
import { caretBlock, insertCodeBlock, insertDivider, toggleLineBlock } from "./block-format.js";
import { KEYBOARD_TARGET_EVENT, type KeyboardTarget, type KeyboardTool, type PictureEmoji } from "./keyboard-target.js";
import { applyFormat, link } from "./format-bar.js";
import { matchMentions, mentionPeople } from "./mention-complete.js";
import type { SlashCommand } from "./slash.js";

/**
 * **The phone's toolbar above the keyboard**, from the editor's side.
 *
 * The bar itself is the shell's (`MobileKeyboardBar.vue`), because only the shell knows where the
 * keyboard is and only the shell can draw over the bottom of the screen without a plugin's shadow
 * root, an embed or CodeMirror's own boxes in the way. What the shell cannot do is edit: every plugin
 * bundles its own copy of this package, so there is no module the two could share. So an editor that
 * takes the focus on a phone **offers itself**: it dispatches {@link KEYBOARD_TARGET_EVENT} from its
 * element, composed so that it leaves the shadow root, carrying a {@link KeyboardTarget} — plain
 * functions over this view — and the shell keeps the last one offered.
 *
 * What the bar shows is what this editor can do. A table, an embed and an upload need the host's
 * context, and arrive as the host's slash commands (`containers.ts`); a host with no such command gets
 * no such button.
 */

/**
 * The host's own emoji for the keyboard's emoji panel, found by what was searched for — a chat server's
 * custom emoji (RocketChat's composer). The completion menu gets them through a source of its own;
 * this is for the panel, which the shell draws and so cannot ask the host itself.
 */
export const keyboardEmoji = Facet.define<
    (query: string) => PictureEmoji[],
    ((query: string) => PictureEmoji[]) | undefined
>({
    combine: (values) => values.at(-1)
});

const ORDER: readonly KeyboardTool[] = ["format", "emoji", "mention", "embed", "table", "attach", "time"];

/** Whether the shell is laid out for a phone. */
function phoneShell(): boolean {
    return typeof document !== "undefined" && document.documentElement.hasAttribute("data-phone");
}

/** A space before what is inserted when the caret is right after a word, so `:name:` and `@` are read as such. */
function spaced(view: EditorView, text: string): string {
    const head = view.state.selection.main.from;
    const before = head > 0 ? view.state.sliceDoc(head - 1, head) : "";
    return /[\p{L}\p{N}]/u.test(before) ? ` ${text}` : text;
}

/** Replaces the selection with `text` and puts the caret after it. */
function insertAtCaret(view: EditorView, text: string): void {
    const { from, to } = view.state.selection.main;
    view.dispatch({
        changes: { from, to, insert: text },
        selection: { anchor: from + text.length },
        userEvent: "input",
        scrollIntoView: true
    });
}

/** Looks a slash command up by id. */
type CommandLookup = (id: string) => SlashCommand | undefined;

/** Runs an edit only while the editor is still on the page. */
type Edit = (run: () => void) => void;

/** The toolbar's tools this editor can honour, in the toolbar's order. */
function offeredTools(view: EditorView, command: CommandLookup): KeyboardTool[] {
    const offered: Record<KeyboardTool, boolean> = {
        format: true,
        emoji: true,
        mention: view.state.facet(mentionPeople) !== undefined,
        embed: command("embed")?.insert !== undefined && command("reference")?.insert !== undefined,
        table: command("table") !== undefined,
        attach: command("upload") !== undefined,
        time: command("time") !== undefined
    };
    return ORDER.filter((tool) => offered[tool]);
}

/** The target's focus, keyboard and state half: what the toolbar reads and how it listens. */
function targetSurface(
    view: EditorView,
    listeners: Set<() => void>,
    live: () => boolean,
    edit: Edit
): Pick<KeyboardTarget, "element" | "focused" | "focus" | "blur" | "quiet" | "formats" | "subscribe"> {
    return {
        element: view.dom,
        focused: () => live() && view.hasFocus,
        focus: () => edit(() => view.focus()),
        blur: () => view.contentDOM.blur(),
        quiet: (on) => {
            if (on) {
                view.contentDOM.setAttribute("inputmode", "none");
            } else {
                view.contentDOM.removeAttribute("inputmode");
            }
        },
        formats: () => {
            const { from, to } = view.state.selection.main;
            return { inline: activeFormats(view.state.doc.toString(), from, to), block: caretBlock(view.state) };
        },
        subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        }
    };
}

/** The target's formatting buttons. */
function targetFormatting(
    view: EditorView,
    edit: Edit
): Pick<KeyboardTarget, "inline" | "link" | "block" | "codeBlock" | "divider" | "indent" | "outdent"> {
    return {
        inline: (format) => edit(() => applyFormat(view, format)),
        link: () => edit(() => link(view)),
        block: (block) => edit(() => view.dispatch(toggleLineBlock(view.state, block))),
        codeBlock: () => edit(() => view.dispatch(insertCodeBlock(view.state))),
        divider: () => edit(() => view.dispatch(insertDivider(view.state))),
        indent: () => edit(() => indentMore(view)),
        outdent: () => edit(() => indentLess(view))
    };
}

/** The target's insertions: emoji, mentions, tables, attachments, timestamps and embeds. */
function targetInsertions(
    view: EditorView,
    command: CommandLookup,
    live: () => boolean,
    edit: Edit
): Pick<KeyboardTarget, "emoji" | "pictureEmoji" | "people" | "mention" | "table" | "attach" | "timestamp" | "embed"> {
    const atCaret = (id: string): void => {
        const found = command(id);
        if (found && live()) {
            const head = view.state.selection.main.head;
            found.apply(view, head, head);
        }
    };
    return {
        emoji: (name) => edit(() => insertAtCaret(view, spaced(view, `:${name}:`))),
        pictureEmoji: (query) => view.state.facet(keyboardEmoji)?.(query) ?? [],
        people: (query) => {
            const people = view.state.facet(mentionPeople);
            return people ? matchMentions(people(), query, 100) : [];
        },
        // The space after is RocketChat's own, as in `mentionCompletions`: a mention is a word.
        mention: (username) => edit(() => insertAtCaret(view, spaced(view, `@${username} `))),
        table: (size) => {
            const found = command("table");
            if (size && found?.sized && live()) {
                const head = view.state.selection.main.head;
                void found.sized(view, head, head, size);
                return;
            }
            atCaret("table");
        },
        attach: () => atCaret("upload"),
        timestamp: (time, format) =>
            edit(() => {
                insertAtCaret(view, spaced(view, `${timestampMarkup(time, format)} `));
                view.focus();
            }),
        embed: (containerId, mode) =>
            edit(() => {
                const { from, to } = view.state.selection.main;
                void command(mode === "embed" ? "embed" : "reference")?.insert?.(view, from, to, containerId);
            })
    };
}

/** What this editor offers the phone's keyboard toolbar. */
function targetFor(view: EditorView, commands: readonly SlashCommand[], listeners: Set<() => void>): KeyboardTarget {
    const command: CommandLookup = (id) => commands.find((candidate) => candidate.id === id);
    const live = (): boolean => view.dom.isConnected;
    const edit: Edit = (run) => {
        if (live()) {
            run();
        }
    };
    return {
        tools: offeredTools(view, command),
        ...targetSurface(view, listeners, live, edit),
        ...targetFormatting(view, edit),
        ...targetInsertions(view, command, live, edit)
    };
}

/**
 * How long the page is left to settle after the window last got shorter before the caret is looked
 * for. The keyboard's own resize is followed a frame later by the shell's (`--mobile-bar`: the bottom
 * bar gives way to the toolbar), and the caret has to be found against the box that is left after both.
 */
const SETTLE_MS = 120;

/** Offers this editor to the phone's keyboard toolbar whenever it takes the focus there. */
export function keyboardTools(commands: readonly SlashCommand[]): Extension {
    return ViewPlugin.fromClass(
        class {
            private readonly listeners = new Set<() => void>();
            private target: KeyboardTarget | undefined;
            private height = typeof window === "undefined" ? 0 : window.innerHeight;
            private timer: ReturnType<typeof setTimeout> | undefined;

            /**
             * **The caret stays above the keyboard.** A tap puts the caret where the finger was and
             * the keyboard then comes up over the lower part of the screen: the window gets shorter
             * (`resizes-content`), and whatever was tapped there is now under it. CodeMirror does not
             * follow — a pointer selection asks for no scroll, and a resize only re-measures — and the
             * browser's own "scroll the focused field into view" sees `.cm-content`, which is the whole
             * document tall here (`note-outer-scroll`), so it finds the field already in view. So the
             * editor asks for the caret itself, once the window and the shell have stopped moving.
             */
            private readonly onResize = (): void => {
                const height = window.innerHeight;
                const shorter = height < this.height;
                this.height = height;
                if (!shorter || !this.view.hasFocus || !phoneShell()) {
                    return;
                }
                clearTimeout(this.timer);
                this.timer = setTimeout(() => {
                    if (this.view.hasFocus && this.view.dom.isConnected) {
                        this.view.dispatch({
                            effects: EditorView.scrollIntoView(this.view.state.selection.main.head, {
                                y: "nearest",
                                yMargin: 24
                            })
                        });
                    }
                }, SETTLE_MS);
            };

            constructor(private readonly view: EditorView) {
                window.addEventListener("resize", this.onResize);
            }

            update(update: ViewUpdate): void {
                if (update.focusChanged && this.view.hasFocus && phoneShell()) {
                    // Built at the first focus rather than with the view: the facets it reads are final
                    // by then, and a desktop editor never builds one at all.
                    this.target ??= targetFor(this.view, commands, this.listeners);
                    this.view.dom.dispatchEvent(
                        new CustomEvent(KEYBOARD_TARGET_EVENT, { bubbles: true, composed: true, detail: this.target })
                    );
                }
                if (this.listeners.size > 0 && (update.docChanged || update.selectionSet)) {
                    for (const listener of this.listeners) {
                        listener();
                    }
                }
            }

            destroy(): void {
                this.listeners.clear();
                clearTimeout(this.timer);
                window.removeEventListener("resize", this.onResize);
            }
        }
    );
}
