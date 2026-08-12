import { focusChanged, lineIsActive } from "./active.js";
import {
    BulletWidget,
    CheckboxWidget,
    CodeBlockHeaderWidget,
    EmbedWidget,
    ImageWidget,
    OrderedMarkWidget,
    RuleWidget,
    TaskHandleWidget
} from "./widgets.js";
import type { EmbedRenderer } from "./widgets.js";
import { syntaxTree } from "@codemirror/language";
import { type EditorState, type Extension, type Range, RangeSet, StateField } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { decodeEmbed, safeUrl } from "@note/editor-model";
import type { SyntaxNodeRef } from "@lezer/common";

/**
 * Live preview (`Note.md` §7.1): the line under the cursor shows raw markdown, every other line
 * renders.
 *
 * Because ADR 0001 makes markdown source the document itself, this is not a rendering pipeline — it
 * is a set of CodeMirror decorations that *hide* markup and *style* what is left. Nothing here
 * changes the document, which is why the editor still round-trips exactly and why the server, which
 * never runs any of this, sees the same bytes the user typed.
 *
 * It comes in two halves, and the split is forced rather than chosen:
 *
 * - **Block replacements** — an embed on its own line, a table, a rule — must come from a
 *   `StateField`. CodeMirror refuses block decorations from a view plugin outright ("Block
 *   decorations may not be specified via plugins"), because the height of a block changes the
 *   viewport the plugin would have been measuring. A state field is computed before layout, so it
 *   cannot create that circularity.
 * - **Everything else** is a view plugin over the *visible ranges only*, which is what keeps a long
 *   document cheap: hiding markup on a line nobody can see costs nothing to skip.
 *
 * Both are rebuilt on every keystroke and every cursor move, since moving the cursor is exactly what
 * reveals and re-hides markup.
 */

/** Markup that is hidden when its line is inactive and shown when the cursor lands on it. */
const HIDDEN_MARKS = new Set([
    "HeaderMark",
    "EmphasisMark",
    "StrikethroughMark",
    "CodeMark",
    "QuoteMark",
    "LinkMark",
    "URL",
    "LinkTitle",
    "SubscriptMark",
    "SuperscriptMark"
]);

/** Inline nodes that get a class so CSS can style the content the marks used to delimit. */
const INLINE_CLASSES: Record<string, string> = {
    Emphasis: "cm-note-em",
    StrongEmphasis: "cm-note-strong",
    Strikethrough: "cm-note-strike",
    InlineCode: "cm-note-code",
    Link: "cm-note-link",
    Autolink: "cm-note-link"
};

const HEADING_LEVELS = ["ATXHeading1", "ATXHeading2", "ATXHeading3", "ATXHeading4", "ATXHeading5", "ATXHeading6"];

const hiddenMark = Decoration.replace({});

export interface LivePreviewOptions {
    /** Mounts an embedded container. Omitted outside the shell — embeds then show their reference. */
    embed?: EmbedRenderer;
}

export function livePreview(options: LivePreviewOptions = {}): Extension {
    const blocks = StateField.define<DecorationSet>({
        create: (state) => buildBlocks(state, options),
        update(value, transaction) {
            // Focus counts as a change here: blurring hides every revealed construct, and a state
            // field that only watched the document and the selection would keep showing the source
            // of whatever line the cursor was left on.
            if (!transaction.docChanged && !transaction.selection && !focusChanged(transaction.effects)) {
                return value;
            }
            return buildBlocks(transaction.state, options);
        },
        provide: (field) => [
            EditorView.decorations.from(field),
            // Widgets are single objects on screen; without this the cursor would step through the
            // source positions they replace and appear to stall.
            EditorView.atomicRanges.of((view) => view.state.field(field))
        ]
    });

    const inline = ViewPlugin.fromClass(
        class {
            decorations: DecorationSet;

            constructor(view: EditorView) {
                this.decorations = buildInline(view, options);
            }

            update(update: ViewUpdate): void {
                if (update.docChanged || update.selectionSet || update.viewportChanged || update.focusChanged) {
                    this.decorations = buildInline(update.view, options);
                }
            }
        },
        {
            decorations: (value) => value.decorations,
            provide: (value) => EditorView.atomicRanges.of((view) => view.plugin(value)?.decorations ?? RangeSet.empty)
        }
    );

    return [blocks, inline, caretOnBlock(blocks)];
}

/**
 * Marks the editor while the caret sits on a line a block widget replaced.
 *
 * `drawSelection` draws the caret as tall as the position it is at, and the position of a block
 * widget is the whole widget — so clicking beside an embed produced a caret the height of the embed,
 * a two-pixel line a hundred and thirty pixels tall down the left of the card. The selection is not
 * wrong (that is the line Backspace deletes, and it should be); only its drawing is, so this says so
 * in an attribute and the stylesheet cuts it back to the height of a line of text.
 */
function caretOnBlock(blocks: StateField<DecorationSet>): Extension {
    return EditorView.editorAttributes.compute([blocks, "selection"], (state) => {
        const head = state.selection.main.head;
        let onBlock = false;
        state.field(blocks).between(head, head, () => {
            onBlock = true;
            return false;
        });
        const attributes: Record<string, string> = onBlock ? { class: "cm-note-block-caret" } : {};
        return attributes;
    });
}

/**
 * The whole document, not the viewport: a state field has no view to ask what is on screen. Blocks
 * are rare — an embed, a table, a rule — so the walk is cheap even though its bound is the document,
 * and the tree it walks is the incremental one the parser already maintains.
 */
function buildBlocks(state: EditorState, options: LivePreviewOptions): DecorationSet {
    const decorations: Range<Decoration>[] = [];
    syntaxTree(state).iterate({
        enter: (node) => {
            switch (node.name) {
                case "Embed":
                    return blockEmbed(node, state, decorations, options);
                case "HorizontalRule":
                    return rule(node, state, decorations);
                default:
                    return;
            }
        }
    });
    return Decoration.set(decorations, true);
}

function buildInline(view: EditorView, options: LivePreviewOptions): DecorationSet {
    const decorations: Range<Decoration>[] = [];
    const state = view.state;

    for (const { from, to } of view.visibleRanges) {
        syntaxTree(state).iterate({
            from,
            to,
            enter: (node) => decorate(node, state, decorations, options)
        });
    }

    // Sorted on our behalf: the tree is walked in document order but a parent's line decoration and
    // a child's replacement can start at the same offset, and getting that order wrong by hand is a
    // silent corruption rather than an error.
    return Decoration.set(decorations, true);
}

// --- blocks -----------------------------------------------------------------------------------------

/** True when the embed is the only thing on its line, and therefore a block rather than a reference. */
function embedIsBlock(node: SyntaxNodeRef, state: EditorState): boolean {
    const line = state.doc.lineAt(node.from);
    return line.text.trim() === state.doc.sliceString(node.from, node.to).trim();
}

/**
 * An embed does not reveal its source, and it is the one construct that does not.
 *
 * Everything else live preview hides is markup *around* content you might want to change: the `##`
 * of a heading, the `>` of a quote, the fences of a code block. Put the cursor there and the marks
 * come back, because that is how you edit them. An embed has no content of its own — it is
 * `!embed[019ff718-3a5e-7524-b39a-4ff21aeeb9d8]{mode=embed}`, a uuid nobody types, edits or reads —
 * so revealing it shows the implementation and hides the thing.
 *
 * It bit hardest right after inserting one: the caret is left on the embed's line, so the container
 * that was just embedded appeared as a line of raw markup and stayed that way until the caret was
 * moved somewhere else. The same happened to every paste that ended with an embed.
 *
 * Deleting one still works, and works better: the replacement is an atomic range, so the caret steps
 * over the whole embed and a single Backspace takes all of it. There was never a case for editing
 * the uuid by hand.
 */
function blockEmbed(
    node: SyntaxNodeRef,
    state: EditorState,
    out: Range<Decoration>[],
    options: LivePreviewOptions
): boolean {
    const ref = decodeEmbed(state.doc.sliceString(node.from, node.to));
    if (!ref || !embedIsBlock(node, state)) {
        return false;
    }
    const line = state.doc.lineAt(node.from);
    out.push(
        Decoration.replace({
            widget: new EmbedWidget(ref, options.embed, true),
            block: true
        }).range(line.from, line.to)
    );
    return false;
}

function rule(node: SyntaxNodeRef, state: EditorState, out: Range<Decoration>[]): boolean {
    if (!lineIsActive(state, node.from)) {
        out.push(Decoration.replace({ widget: new RuleWidget(), block: true }).range(node.from, node.to));
    }
    return false;
}

// --- everything else --------------------------------------------------------------------------------

function decorate(
    node: SyntaxNodeRef,
    state: EditorState,
    out: Range<Decoration>[],
    options: LivePreviewOptions
): boolean | void {
    const name = node.name;

    const headingLevel = HEADING_LEVELS.indexOf(name);
    if (headingLevel >= 0) {
        out.push(Decoration.line({ class: `cm-note-heading cm-note-h${headingLevel + 1}` }).range(node.from));
        return;
    }

    if (name === "Blockquote") {
        for (let pos = node.from; pos <= node.to;) {
            const line = state.doc.lineAt(pos);
            // The bar stands in for the `>` marks. While they are showing it would be saying the
            // same thing twice, and the indent it comes with shifts the source sideways.
            const active = lineIsActive(state, line.from);
            out.push(
                Decoration.line({ class: active ? "cm-note-quote cm-note-quote-source" : "cm-note-quote" }).range(
                    line.from
                )
            );
            pos = line.to + 1;
        }
        return;
    }

    if (name === "FencedCode") {
        const first = state.doc.lineAt(node.from).number;
        const last = state.doc.lineAt(node.to).number;
        // A collapsed fence keeps its line — the document still has one there — but not its height:
        // it becomes the block's padding instead of a blank row of code. Revealed, it is a line of
        // source like any other.
        const collapsed = !lineIsActive(state, node.from);
        // The block is drawn as wide as its widest line and no wider (see `style.css`). Measured over
        // every line including the fences, so that revealing the source does not resize the block
        // under the pointer.
        let columns = 0;
        for (let number = first; number <= last; number++) {
            columns = Math.max(columns, state.doc.line(number).length);
        }
        for (let number = first; number <= last; number++) {
            const line = state.doc.line(number);
            const classes = ["cm-note-codeblock"];
            if (number === first) {
                classes.push("cm-note-codeblock-open");
            }
            if (number === last) {
                classes.push("cm-note-codeblock-close");
            }
            if (collapsed && (number === first || number === last)) {
                classes.push("cm-note-fence-hidden");
            }
            out.push(
                Decoration.line({
                    class: classes.join(" "),
                    attributes: { style: `--cm-note-cols: ${columns}` }
                }).range(line.from)
            );
        }
        fences(node, state, out);
        // Do not descend. The generic `HIDDEN_MARKS` rule would hide every `CodeMark` in the block,
        // including the backticks of the fence, which `fences` handles per line instead — and the
        // highlighter's tokens inside `CodeText` are not ours to decorate.
        return false;
    }

    // A rule is replaced wholesale by the block field; decorating its insides would be decorating
    // something nobody can see, and a line decoration inside a replaced block is a conflict rather
    // than a no-op.
    if (name === "HorizontalRule") {
        return false;
    }

    if (name === "Embed") {
        return inlineEmbed(node, state, out, options);
    }

    if (name === "Image") {
        if (!lineIsActive(state, node.from)) {
            const source = state.doc.sliceString(node.from, node.to);
            const match = /^!\[([^\]]*)\]\(([^)\s]+)/.exec(source);
            const src = match ? safeUrl(match[2]) : null;
            if (match && src) {
                out.push(Decoration.replace({ widget: new ImageWidget(src, match[1]) }).range(node.from, node.to));
                return false;
            }
        }
        return;
    }

    if (name === "ListMark") {
        if (lineIsActive(state, node.from)) {
            return;
        }
        // `ListItem(ListMark, Task(TaskMarker, …))` — a task item's marker is a checkbox, and GFM
        // renders those lists without a bullet (`list-style: none`). Showing both is the markdown
        // leaking through: the `-` is list syntax, not content, and the checkbox already says
        // "item". Its slot becomes the drag grip instead — see `task-drag.ts`.
        if (node.node.nextSibling?.name === "Task") {
            out.push(Decoration.replace({ widget: new TaskHandleWidget() }).range(node.from, node.to));
            return;
        }
        if (node.node.parent?.parent?.name === "BulletList") {
            out.push(Decoration.replace({ widget: new BulletWidget() }).range(node.from, node.to));
            return;
        }
        if (node.node.parent?.parent?.name === "OrderedList") {
            const label = orderedLabel(node, state);
            if (label !== null) {
                out.push(Decoration.replace({ widget: new OrderedMarkWidget(label) }).range(node.from, node.to));
            }
        }
        return;
    }

    if (name === "TaskMarker") {
        if (!lineIsActive(state, node.from)) {
            const checked = state.doc.sliceString(node.from, node.to).toLowerCase().includes("x");
            out.push(Decoration.replace({ widget: new CheckboxWidget(checked) }).range(node.from, node.to));
        }
        return;
    }

    const inlineClass = INLINE_CLASSES[name];
    if (inlineClass) {
        out.push(Decoration.mark({ class: inlineClass }).range(node.from, node.to));
        return;
    }

    if (name === "URL" && node.node.parent?.name === "Autolink") {
        // `<https://example.com>` is a link whose URL *is* its text. Hiding it the way a `[label](url)`
        // tail is hidden would leave an empty line behind.
        return;
    }

    if (HIDDEN_MARKS.has(name) && !lineIsActive(state, node.from)) {
        // A link's label stays, its `](https://…)` tail goes. That is the whole of what distinguishes
        // a rendered link from its source, and it falls out of hiding the marks rather than needing a
        // rule of its own.
        out.push(hiddenMark.range(node.from, hideTo(state, name, node)));
    }
}

/**
 * What number an ordered item should *show*, as against the one it is written with.
 *
 * CommonMark takes the start from the first item's number and counts from there, ignoring what the
 * later items say — which is why `1.` on every line is the idiomatic way to write a list you intend to
 * reorder. Every renderer prints 1, 2, 3; live preview printed 1, 1, 1, and the document looked wrong
 * while being right.
 *
 * The position is counted rather than read from the item, so it survives the things that make a
 * document's list numbering interesting: a list starting at 5, a nested list restarting at 1 (its own
 * `OrderedList` node, so its items are counted against that one), and a paragraph splitting one list
 * into two, which is two `OrderedList` nodes and therefore two counts.
 *
 * Returns null when the shape is not what it claims to be — an unnumbered mark, or an item that is
 * somehow not among its parent's children — and the mark is then left exactly as written. Showing the
 * source is always a defensible answer; showing an invented number is not.
 */
function orderedLabel(mark: SyntaxNodeRef, state: EditorState): string | null {
    const item = mark.node.parent;
    const list = item?.parent;
    if (!item || !list) {
        return null;
    }
    const delimiter = /^\d+([.)])/.exec(state.doc.sliceString(mark.from, mark.to))?.[1];
    if (!delimiter) {
        return null;
    }

    let start: number | undefined;
    let index = 0;
    for (let child = list.firstChild; child; child = child.nextSibling) {
        if (child.name !== "ListItem") {
            continue;
        }
        if (start === undefined && child.firstChild?.name === "ListMark") {
            const first = state.doc.sliceString(child.firstChild.from, child.firstChild.to);
            start = Number(/^(\d+)/.exec(first)?.[1] ?? 1);
        }
        if (child.from === item.from) {
            return `${(start ?? 1) + index}${delimiter}`;
        }
        index++;
    }
    return null;
}

/**
 * How far a hidden mark reaches.
 *
 * `##` and `>` are separated from their content by a space that belongs to the *syntax*, not to the
 * text — lezer leaves it out of the mark node, so hiding the mark alone leaves the space behind and
 * every heading and every quoted line sits one space further right than the prose around it. It
 * reads as a wonky indent that gets worse the larger the heading is, because the space is sized in
 * the heading's own font.
 */
function hideTo(state: EditorState, name: string, node: SyntaxNodeRef): number {
    if (name !== "HeaderMark" && name !== "QuoteMark") {
        return node.to;
    }
    const line = state.doc.lineAt(node.from);
    let to = node.to;
    while (to < line.to && state.doc.sliceString(to, to + 1) === " ") {
        to++;
    }
    return to;
}

/**
 * The ``` lines of a fenced block, which are markup like any other and hide like any other.
 *
 * Per *line*, not per block: revealing the fences whenever the cursor is anywhere inside the code
 * would shift the whole block by two lines as soon as you started typing in it. Put the cursor on the
 * fence itself — where you go to change the language — and the backticks come back.
 *
 * The opening line keeps its height and shows the language instead, so the block still announces what
 * it is; the closing line empties out and reads as the block's bottom padding.
 */
function fences(node: SyntaxNodeRef, state: EditorState, out: Range<Decoration>[]): void {
    const marks: { from: number; to: number }[] = [];
    let info = "";
    for (let child = node.node.firstChild; child; child = child.nextSibling) {
        if (child.name === "CodeInfo") {
            info = state.doc.sliceString(child.from, child.to);
        } else if (child.name === "CodeMark") {
            marks.push({ from: child.from, to: child.to });
        }
    }
    if (marks.length === 0) {
        return;
    }

    const open = state.doc.lineAt(marks[0]!.from);
    // An unterminated fence at the end of the document has only the opening mark, and its body runs
    // to the end of the block.
    const close = marks.length > 1 ? state.doc.lineAt(marks[marks.length - 1]!.from) : null;
    const bodyEnd = close ? close.from - 1 : node.to;

    if (!lineIsActive(state, open.from)) {
        const body = open.to < bodyEnd ? state.doc.sliceString(open.to + 1, bodyEnd) : "";
        out.push(
            Decoration.replace({ widget: new CodeBlockHeaderWidget(info.trim(), body) }).range(open.from, open.to)
        );
    }

    if (close && close.number !== open.number && !lineIsActive(state, close.from)) {
        out.push(hiddenMark.range(close.from, close.to));
    }
}

function inlineEmbed(
    node: SyntaxNodeRef,
    state: EditorState,
    out: Range<Decoration>[],
    options: LivePreviewOptions
): boolean {
    // A block embed belongs to the state field; this is the one sitting inside a sentence.
    if (embedIsBlock(node, state)) {
        return false;
    }
    const ref = decodeEmbed(state.doc.sliceString(node.from, node.to));
    if (!ref) {
        return false;
    }
    out.push(Decoration.replace({ widget: new EmbedWidget(ref, options.embed, false) }).range(node.from, node.to));
    return false;
}
