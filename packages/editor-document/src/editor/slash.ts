import {
    type Completion,
    type CompletionContext,
    type CompletionResult,
    type CompletionSource,
    acceptCompletion,
    autocompletion
} from "@codemirror/autocomplete";
import { Facet, Prec, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { emojiCompletions, emojiOptionGlyph } from "./emoji-complete.js";
import { timestampCommand } from "./timestamp-command.js";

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
    /**
     * Makes the command a **search**: type `/embed invoice` and the menu becomes what that found.
     *
     * The alternative — and what this replaced — is choosing the command and then being handed a
     * modal picker. Which is a dialog over the document you were writing in, for the sake of a query
     * you had already started typing. Here the query is part of the command, the results are the same
     * list the commands were in, and nothing covers the page.
     *
     * Called on every keystroke past the space, so an implementation should be cheap or debounced by
     * the transport; returning fewer, better results beats returning many.
     */
    search?(query: string): Promise<SlashResult[]>;
    /**
     * For a command that places a container: place this one, chosen somewhere other than the menu.
     *
     * The phone's keyboard toolbar picks the container in a panel of the shell's (`keyboard-tools.ts`)
     * and needs the command's own way of writing it — the loop check, the line of its own — without
     * the picker `apply` would open.
     */
    insert?(view: EditorView, from: number, to: number, containerId: string): Promise<void>;
    /**
     * For the table command: make one of this size. The phone's keyboard toolbar asks for the size in
     * a panel of the shell's; the menu's `apply` makes the default 3 × 3.
     */
    sized?(view: EditorView, from: number, to: number, size: { rows: number; columns: number }): Promise<void>;
}

/** One result of a {@link SlashCommand.search}: what the menu shows, and what picking it does. */
export interface SlashResult {
    id: string;
    label: string;
    detail?: string;
    apply(view: EditorView, from: number, to: number): void;
}

/**
 * Where {@link insert} leaves the cursor. A NUL rather than something readable because half these
 * snippets are markdown and markdown has claimed most of the punctuation — a table template is
 * nothing but pipes.
 */
export const CARET = "\u0000";

/**
 * A {@link SlashResult.apply} that replaces the typed command with `text`, leaving the caret where
 * {@link CARET} marks it (or at the end) and the marker itself removed.
 */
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
 * "Upload a file" needs the blob API, neither of which this package can reach (`containers.ts`).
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
    { id: "rule", label: "Divider", keywords: ["hr", "horizontal"], apply: insert("---\n") },
    timestampCommand
];

/**
 * The menu's appearance, as a CodeMirror theme rather than a rule in `style.css`.
 *
 * Everything else this editor draws is styled in that file, adopted into the plugin's shadow root.
 * The tooltip cannot be, and the reason is ordering rather than taste: its looks come from *base*
 * themes — `@codemirror/view` paints `.cm-tooltip` `#f5f5f5` with a grey border, `@codemirror/autocomplete`
 * paints the selected row `#17c` — whose selectors are three and four classes deep and are injected
 * into the same shadow root as a `<style>` element. Adopted stylesheets are ordered *before* a shadow
 * root's own, so an equally specific rule in `style.css` silently loses, and beating them means
 * outrunning generated class names by hand. A theme is mounted after every base theme by
 * construction, which is exactly the guarantee needed here.
 *
 * The values are the shell's tokens, which reach in by inheritance across the shadow boundary like
 * every other colour in this package. The fallbacks are for the editor used outside the shell.
 */
const slashTheme = EditorView.theme({
    ".cm-tooltip.cm-tooltip-autocomplete": {
        border: "1px solid var(--border, #d4d4d8)",
        borderRadius: "calc(var(--radius, 0.625rem) - 2px)",
        background: "var(--popover, var(--background, #fff))",
        color: "var(--popover-foreground, var(--foreground, inherit))",
        boxShadow: "0 10px 24px -8px rgb(0 0 0 / 25%)",
        overflow: "hidden",

        "& > ul": {
            // Not monospace, which is the base theme's choice and the right one for identifiers.
            // These are sentences — "Bulleted list", "Embed a container".
            fontFamily: "inherit",
            fontSize: "0.875rem",
            maxHeight: "17rem",
            padding: "0.25rem"
        },

        "& > ul > li": {
            display: "flex",
            alignItems: "baseline",
            gap: "0.5rem",
            padding: "0.3rem 0.5rem",
            borderRadius: "calc(var(--radius, 0.625rem) - 4px)",
            lineHeight: 1.4
        },

        // `[aria-selected]` and not `:hover`: this is a keyboard menu that also takes the mouse, and
        // CodeMirror moves the selection on pointer move — so the two never disagree, and styling
        // hover separately would light two rows at once.
        "& > ul > li[aria-selected]": {
            background: "var(--accent, #e4e4e7)",
            color: "var(--accent-foreground, inherit)"
        },

        "& .cm-completionLabel": {
            flex: "1 1 auto",
            minWidth: 0,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap"
        },

        "& .cm-note-emoji-option": {
            flex: "none",
            alignSelf: "center",
            inlineSize: "1.25rem",
            textAlign: "center",
            fontSize: "1.125rem",
            lineHeight: 1
        },

        // A host's own emoji is a picture, drawn the size the characters beside it are.
        "& .cm-note-emoji-option-picture": {
            blockSize: "1.25rem",
            objectFit: "contain"
        },

        "& .cm-completionDetail": {
            flex: "none",
            color: "var(--muted-foreground, #71717a)",
            fontStyle: "normal",
            fontSize: "0.8125rem"
        }
    }
});

/**
 * Completions a host adds to the editor's one menu — a chat composer's `@mention`.
 *
 * A facet rather than a second `autocompletion`, because two of those are two configurations
 * CodeMirror merges by taking whichever it met first, and one of them would lose its sources. A host
 * passes `completionSources.of(source)` in its extensions; the menu below asks every one of them.
 */
export const completionSources = Facet.define<CompletionSource>();

function fromHosts(context: CompletionContext): CompletionResult | Promise<CompletionResult | null> | null {
    const results = context.state.facet(completionSources).map((source) => source(context));
    if (results.some((result) => result instanceof Promise)) {
        return Promise.all(results).then((settled) => settled.find((result) => result) ?? null);
    }
    return (results as (CompletionResult | null)[]).find((result) => result) ?? null;
}

/**
 * The editor's one completion menu: slash commands, `:emoji:` (`emoji-complete.ts`) and whatever
 * the host added through {@link completionSources}. One `autocompletion` for all of them, because
 * two would be two configurations CodeMirror merges by taking whichever it met first.
 */
export function slashCommands(commands: SlashCommand[] = defaultSlashCommands): Extension {
    return [
        autocompletion({
            // The host's first. With `filter: false` — which every source here uses — CodeMirror orders
            // options by the order of the sources that produced them and ignores `boost`, so this
            // order is the ranking: a chat server's `/poll` above `/table` at the start of a message.
            // A server's own `:emoji:` is not a host source: it is ranked with the standard ones in
            // `emojiCompletions`, through the `hostEmoji` facet.
            override: [fromHosts, (context) => complete(context, commands), emojiCompletions],
            // The list is short and known; showing it the moment `/` is typed is the point.
            activateOnTyping: true,
            icons: false,
            // Before the label, where an icon would be. Slash commands have none and draw nothing.
            addToOptions: [{ render: emojiOptionGlyph, position: 20 }]
        }),
        /**
         * Tab takes the highlighted command, as Enter does.
         *
         * Completion's own keymap binds Enter and nothing else, and Tab is what half of everything
         * else accepts a suggestion with — a shell, an IDE, the browser's own address bar. Pressing it
         * here indented the line instead, which is a strange answer to a menu that is plainly open.
         *
         * `acceptCompletion` refuses when no menu is up, so Tab falls straight through to
         * `indentWithTab` the rest of the time. It has to outrank that binding to get the chance,
         * which `Prec.highest` does — the same precedence completion gives its own keys.
         */
        Prec.highest(keymap.of([{ key: "Tab", run: acceptCompletion }])),
        slashTheme
    ];
}

function complete(
    context: CompletionContext,
    commands: SlashCommand[]
): CompletionResult | Promise<CompletionResult | null> | null {
    // Only at the start of a word, so a URL's slashes and `and/or` do not open a menu. The optional
    // tail after a space is what a searching command reads as its query; without one of those in the
    // list, `/foo bar` stops matching at the space like it always did.
    const match = context.matchBefore(/(?:^|\s)\/[\w-]*(?: [^\n]*)?$/);
    if (!match) {
        return null;
    }
    const from = match.text.startsWith("/") ? match.from : match.from + 1;
    const typed = context.state.sliceDoc(from + 1, context.pos);
    const space = typed.indexOf(" ");
    if (space >= 0) {
        const command = commands.find((candidate) => candidate.id === typed.slice(0, space).toLowerCase());
        if (!command?.search) {
            return null;
        }
        return searchOptions(command, typed.slice(space + 1), from);
    }
    const query = typed.toLowerCase();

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

/**
 * The second half of a searching command, as menu options.
 *
 * `filter: false` throughout, because the *search* decided what matches — CodeMirror would otherwise
 * re-filter the results against the literal text `/embed inv`, which no title contains.
 */
async function searchOptions(command: SlashCommand, query: string, from: number): Promise<CompletionResult | null> {
    const results = await command.search!(query.trim());
    if (results.length === 0) {
        return null;
    }
    return {
        from,
        filter: false,
        options: results.map((result) => ({
            label: `${command.id}:${result.id}`,
            displayLabel: result.label,
            detail: result.detail,
            apply: (view: EditorView, _completion: Completion, applyFrom: number, applyTo: number) => {
                result.apply(view, applyFrom, applyTo);
            }
        }))
    };
}

function matches(command: SlashCommand, query: string): boolean {
    if (query === "") {
        return true;
    }
    return [command.id, command.label, ...(command.keywords ?? [])].some((term) => term.toLowerCase().includes(query));
}
