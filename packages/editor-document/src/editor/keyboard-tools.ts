import { startCompletion } from "@codemirror/autocomplete";
import { indentLess, indentMore } from "@codemirror/commands";
import { Facet, type Extension } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import { activeFormats } from "@note/editor-model";
import { caretBlock, insertCodeBlock, insertDivider, toggleLineBlock } from "./block-format.js";
import { KEYBOARD_TARGET_EVENT, type KeyboardTarget, type KeyboardTool } from "./keyboard-target.js";
import { applyFormat, link } from "./format-bar.js";
import { completionSources, type SlashCommand } from "./slash.js";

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
 * no such button. A host may narrow the set further with {@link keyboardToolsOnly}.
 */

const ORDER: readonly KeyboardTool[] = ["format", "emoji", "mention", "embed", "table", "attach", "time"];

const toolSet = Facet.define<readonly KeyboardTool[], readonly KeyboardTool[] | undefined>({
    combine: (values) => values.at(-1)
});

/**
 * Only these buttons, for a host that wants fewer than it could have: a chat's composer has the
 * commands a page has, and a table or a timestamp in a chat message is not what a phone's bar is for.
 */
export function keyboardToolsOnly(tools: readonly KeyboardTool[]): Extension {
    return toolSet.of(tools);
}

function phoneShell(): boolean {
    return typeof document !== "undefined" && document.documentElement.hasAttribute("data-phone");
}

/** A space before what is inserted when the caret is right after a word, so `:name:` and `@` are read as such. */
function spaced(view: EditorView, text: string): string {
    const head = view.state.selection.main.from;
    const before = head > 0 ? view.state.sliceDoc(head - 1, head) : "";
    return /[\p{L}\p{N}]/u.test(before) ? ` ${text}` : text;
}

function insertAtCaret(view: EditorView, text: string): void {
    const { from, to } = view.state.selection.main;
    view.dispatch({
        changes: { from, to, insert: text },
        selection: { anchor: from + text.length },
        userEvent: "input",
        scrollIntoView: true
    });
}

function targetFor(view: EditorView, commands: readonly SlashCommand[], listeners: Set<() => void>): KeyboardTarget {
    const command = (id: string): SlashCommand | undefined => commands.find((candidate) => candidate.id === id);
    const live = (): boolean => view.dom.isConnected;
    const atCaret = (id: string): void => {
        const found = command(id);
        if (found && live()) {
            const head = view.state.selection.main.head;
            found.apply(view, head, head);
        }
    };
    const offered: Record<KeyboardTool, boolean> = {
        format: true,
        emoji: true,
        mention: view.state.facet(completionSources).length > 0,
        embed: command("embed")?.insert !== undefined && command("reference")?.insert !== undefined,
        table: command("table") !== undefined,
        attach: command("upload") !== undefined,
        time: command("time") !== undefined
    };
    const narrowed = view.state.facet(toolSet);
    const tools = ORDER.filter((tool) => offered[tool] && (!narrowed || narrowed.includes(tool)));
    const edit = (run: () => void): void => {
        if (live()) {
            run();
        }
    };
    return {
        tools,
        element: view.dom,
        focused: () => live() && view.hasFocus,
        focus: () => edit(() => view.focus()),
        blur: () => view.contentDOM.blur(),
        formats: () => {
            const { from, to } = view.state.selection.main;
            return { inline: activeFormats(view.state.doc.toString(), from, to), block: caretBlock(view.state) };
        },
        subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        inline: (format) => edit(() => applyFormat(view, format)),
        link: () => edit(() => link(view)),
        block: (block) => edit(() => view.dispatch(toggleLineBlock(view.state, block))),
        codeBlock: () => edit(() => view.dispatch(insertCodeBlock(view.state))),
        divider: () => edit(() => view.dispatch(insertDivider(view.state))),
        indent: () => edit(() => indentMore(view)),
        outdent: () => edit(() => indentLess(view)),
        emoji: (name) => edit(() => insertAtCaret(view, spaced(view, `:${name}:`))),
        mention: () =>
            edit(() => {
                insertAtCaret(view, spaced(view, "@"));
                view.focus();
                startCompletion(view);
            }),
        table: () => atCaret("table"),
        attach: () => atCaret("upload"),
        time: () => atCaret("time"),
        embed: (containerId, mode) =>
            edit(() => {
                const { from, to } = view.state.selection.main;
                void command(mode === "embed" ? "embed" : "reference")?.insert?.(view, from, to, containerId);
            })
    };
}

/** Offers this editor to the phone's keyboard toolbar whenever it takes the focus there. */
export function keyboardTools(commands: readonly SlashCommand[]): Extension {
    return ViewPlugin.fromClass(
        class {
            private readonly listeners = new Set<() => void>();
            private target: KeyboardTarget | undefined;

            constructor(private readonly view: EditorView) {}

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
            }
        }
    );
}
