import { lineIsActive, rangeIsActive } from "./active.js";
import { BulletWidget, CheckboxWidget, EmbedWidget, ImageWidget, RuleWidget, TableWidget } from "./widgets.js";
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
            if (!transaction.docChanged && !transaction.selection) {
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
                if (update.docChanged || update.selectionSet || update.viewportChanged) {
                    this.decorations = buildInline(update.view, options);
                }
            }
        },
        {
            decorations: (value) => value.decorations,
            provide: (value) => EditorView.atomicRanges.of((view) => view.plugin(value)?.decorations ?? RangeSet.empty)
        }
    );

    return [blocks, inline];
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
                case "Table":
                    return table(node, state, decorations);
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
    if (rangeIsActive(state, line.from, line.to)) {
        return false;
    }
    out.push(
        Decoration.replace({
            widget: new EmbedWidget(ref, options.embed, true),
            block: true
        }).range(line.from, line.to)
    );
    return false;
}

function table(node: SyntaxNodeRef, state: EditorState, out: Range<Decoration>[]): boolean {
    if (!rangeIsActive(state, node.from, node.to)) {
        out.push(
            Decoration.replace({
                widget: new TableWidget(state.doc.sliceString(node.from, node.to)),
                block: true
            }).range(node.from, node.to)
        );
    }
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
            out.push(Decoration.line({ class: "cm-note-quote" }).range(line.from));
            pos = line.to + 1;
        }
        return;
    }

    if (name === "FencedCode" || name === "CodeBlock") {
        for (let pos = node.from; pos <= node.to;) {
            const line = state.doc.lineAt(pos);
            out.push(Decoration.line({ class: "cm-note-codeblock" }).range(line.from));
            pos = line.to + 1;
        }
        // Do not descend: `CodeMark` inside a fence is the fence itself, and hiding it would make a
        // code block indistinguishable from the paragraph above it.
        return false;
    }

    // Tables and rules are replaced wholesale by the block field; decorating their insides would be
    // decorating something nobody can see, and a line decoration inside a replaced block is a
    // conflict rather than a no-op.
    if (name === "Table" || name === "HorizontalRule") {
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
        const parent = node.node.parent?.parent?.name;
        if (parent === "BulletList" && !lineIsActive(state, node.from)) {
            out.push(Decoration.replace({ widget: new BulletWidget() }).range(node.from, node.to));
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
        out.push(hiddenMark.range(node.from, node.to));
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
    if (!ref || rangeIsActive(state, node.from, node.to)) {
        return false;
    }
    out.push(Decoration.replace({ widget: new EmbedWidget(ref, options.embed, false) }).range(node.from, node.to));
    return false;
}
