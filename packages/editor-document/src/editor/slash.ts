import {
    type Completion,
    type CompletionContext,
    type CompletionResult,
    autocompletion
} from "@codemirror/autocomplete";
import type { Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";

/**
 * Slash commands (§7.1), built on CodeMirror's completion machinery rather than a bespoke popup.
 *
 * The reuse is not laziness: completion already handles the parts that are tedious and easy to get
 * subtly wrong — a list that filters as you type, keyboard navigation that does not fight the
 * editor's own bindings, dismissal on Escape, and positioning near the cursor rather than near the
 * pointer.
 *
 * A command's `apply` receives the range covering the `/query` that invoked it, so it replaces the
 * trigger rather than leaving it behind.
 */
export interface SlashCommand {
    id: string;
    label: string;
    /** Shown to the right of the label. */
    detail?: string;
    /** Extra words that should match — "bullet" finding "Bulleted list". */
    keywords?: string[];
    apply(view: EditorView, from: number, to: number): void;
}

/**
 * Where {@link insert} leaves the cursor. A NUL rather than something readable because half these
 * snippets are markdown and markdown has claimed most of the punctuation — a table template is
 * nothing but pipes.
 */
export const CARET = "\u0000";

export function insert(text: string): (view: EditorView, from: number, to: number) => void {
    const caret = text.indexOf(CARET);
    const body = caret >= 0 ? text.slice(0, caret) + text.slice(caret + 1) : text;
    return (view, from, to) => {
        view.dispatch({
            changes: { from, to, insert: body },
            selection: { anchor: from + (caret >= 0 ? caret : body.length) },
            scrollIntoView: true
        });
    };
}

/**
 * The commands every document has. A host adds to these — "Embed a container" needs a picker and
 * "Upload a file" needs the blob API, neither of which this package can reach.
 */
export const defaultSlashCommands: SlashCommand[] = [
    { id: "h1", label: "Heading 1", keywords: ["title"], apply: insert("# ") },
    { id: "h2", label: "Heading 2", apply: insert("## ") },
    { id: "h3", label: "Heading 3", apply: insert("### ") },
    { id: "bullet", label: "Bulleted list", keywords: ["ul", "unordered", "list"], apply: insert("- ") },
    { id: "ordered", label: "Numbered list", keywords: ["ol", "list"], apply: insert("1. ") },
    { id: "task", label: "Task list", keywords: ["todo", "checkbox"], apply: insert("- [ ] ") },
    { id: "quote", label: "Quote", keywords: ["blockquote"], apply: insert("> ") },
    { id: "code", label: "Code block", keywords: ["fence", "pre"], apply: insert(`\`\`\`\n${CARET}\n\`\`\``) },
    // No table here. A table is a container (`@note/plugin-table`), so inserting one means creating
    // it, which needs the host's `ContainerContext` — the command lives in `embedCommands` instead.
    { id: "rule", label: "Divider", keywords: ["hr", "horizontal"], apply: insert("---\n") }
];

export function slashCommands(commands: SlashCommand[] = defaultSlashCommands): Extension {
    return autocompletion({
        override: [(context) => complete(context, commands)],
        // The list is short and known; showing it the moment `/` is typed is the point.
        activateOnTyping: true,
        icons: false
    });
}

function complete(context: CompletionContext, commands: SlashCommand[]): CompletionResult | null {
    // Only at the start of a word, so a URL's slashes and `and/or` do not open a menu.
    const match = context.matchBefore(/(?:^|\s)\/[\w-]*$/);
    if (!match) {
        return null;
    }
    const from = match.text.startsWith("/") ? match.from : match.from + 1;
    const query = context.state.sliceDoc(from + 1, context.pos).toLowerCase();

    // Filtered here rather than by CodeMirror, because CodeMirror matches the label and we want the
    // keywords to match too: "bullet" has to find "Bulleted list" and so has "ul".
    const options: Completion[] = commands
        .filter((command) => matches(command, query))
        .map((command) => ({
            label: `/${command.id}`,
            displayLabel: command.label,
            detail: command.detail,
            apply: (view: EditorView, _completion: Completion, applyFrom: number, applyTo: number) => {
                command.apply(view, applyFrom, applyTo);
            }
        }));

    if (options.length === 0) {
        return null;
    }
    return { from, options, filter: false };
}

function matches(command: SlashCommand, query: string): boolean {
    if (query === "") {
        return true;
    }
    return [command.id, command.label, ...(command.keywords ?? [])].some((term) => term.toLowerCase().includes(query));
}
