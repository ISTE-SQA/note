import { containerIdOfLink } from "../container-link.js";
import { focusChanged, lineIsActive } from "./active.js";
import {
    BulletWidget,
    CheckboxWidget,
    CodeBlockHeaderWidget,
    EmbedWidget,
    EmojiWidget,
    ImageWidget,
    OrderedMarkWidget,
    RuleWidget,
    TaskHandleWidget,
    TimestampWidget
} from "./widgets.js";
import type { EmbedRenderer } from "./widgets.js";
import { syntaxTree } from "@codemirror/language";
import {
    EditorSelection,
    type EditorState,
    type Extension,
    type Line,
    type Range,
    RangeSet,
    StateField
} from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { decodeEmbed, emojiNamed, matchTimestamp, safeUrl, widthTail } from "@note/editor-model";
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

/** What the host lends live preview. */
export interface LivePreviewOptions {
    /** Mounts an embedded container. Omitted outside the shell — embeds then show their reference. */
    embed?: EmbedRenderer;
}

/** The live-preview extension: the block field, the inline view plugin and their caret rules (see the module comment). */
export function livePreview(options: LivePreviewOptions = {}): Extension {
    const blocks = StateField.define<DecorationSet>({
        create: (state) => buildBlocks(state, options),
        update(value, transaction) {
            // Focus counts as a change here: blurring hides every revealed construct, and a state
            // field that only watched the document and the selection would keep showing the source
            // of whatever line the cursor was left on.
            //
            // And so does the parser getting further — see `parsedFurther`.
            if (
                !transaction.docChanged &&
                !transaction.selection &&
                !focusChanged(transaction.effects) &&
                !parsedFurther(transaction.startState, transaction.state)
            ) {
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
            atomic: DecorationSet;

            constructor(view: EditorView) {
                const pass = buildInline(view, options);
                this.decorations = pass.decorations;
                this.atomic = pass.atomic;
            }

            update(update: ViewUpdate): void {
                if (
                    update.docChanged ||
                    update.selectionSet ||
                    update.viewportChanged ||
                    update.focusChanged ||
                    parsedFurther(update.startState, update.state)
                ) {
                    const pass = buildInline(update.view, options);
                    this.decorations = pass.decorations;
                    this.atomic = pass.atomic;
                }
            }
        },
        {
            decorations: (value) => value.decorations,
            // Only the half that stands in for source; see `Sink`.
            provide: (value) => EditorView.atomicRanges.of((view) => view.plugin(value)?.atomic ?? RangeSet.empty)
        }
    );

    return [blocks, inline, caretOnBlock(blocks), pictureSelection()];
}

/**
 * **Whether the parser got further between two states**, which is a change to what is on the page.
 *
 * CodeMirror parses a document as far as the viewport within a few milliseconds' budget and finishes
 * the rest in the background, announcing each step with a transaction that changes nothing but the
 * tree. Both halves above read the tree, and neither listened for that: a document that fits on one
 * screen opened with its last lines as raw source — the bottom four of a twenty-item checklist drawn as
 * `- [x] Jacke` while the sixteen above them were boxes — and stayed that way, because nothing else
 * happens to a page nobody has to scroll. Scrolling was the cure only because a new viewport rebuilt
 * the decorations from the tree the parser had finished by then (reported 2026-10-05). The syntax
 * colours were right all along, which is why the stuck marker was orange: the highlighter does listen.
 */
function parsedFurther(before: EditorState, after: EditorState): boolean {
    return syntaxTree(before) !== syntaxTree(after);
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

/** What an `Image` node draws as, and how far the decoration that replaces it reaches. */
interface Picture {
    src: string;
    alt: string;
    width: number | undefined;
    /** Past the closing paren, and past the `{width=…}` when there is one. */
    to: number;
}

/**
 * The picture at an `Image` node, or null when it is markup that renders as text.
 *
 * One function because two callers have to agree about the range to the character: the decoration
 * that replaces it, and the press beside it that selects it. They disagreed once, over the
 * `{width=…}` tail — markdown has no node for it, so it is not in `node.to` — and the visible half of
 * that is a picture with an option list printed as prose beside it.
 */
function pictureAt(state: EditorState, from: number, to: number): Picture | null {
    const match = /^!\[([^\]]*)\]\(([^)\s]+)/.exec(state.doc.sliceString(from, to));
    const src = match ? safeUrl(match[2]) : null;
    if (!match || !src) {
        return null;
    }
    const tail = widthTail(state.doc.sliceString(to, Math.min(state.doc.length, to + 300)), 0);
    return { src, alt: match[1], width: tail?.width, to: to + (tail?.to ?? 0) };
}

/** Whether some non-empty selection range contains the whole of `[from, to]`. */
function wholeOf(state: EditorState, from: number, to: number): boolean {
    return state.selection.ranges.some((range) => !range.empty && range.from <= from && range.to >= to);
}

/**
 * The picture a line **consists of**, or null when the line is anything else.
 *
 * An illustration in the middle of a sentence is part of the sentence, and clicking after it means
 * putting the caret after it. A picture alone on a line is an object, and reads as one: it is the
 * same shape on the page as a card, drawn by the same kind of widget, and the only difference is that
 * markdown gives it an inline node instead of a block one.
 */
function lonePicture(state: EditorState, line: Line): { from: number; to: number } | null {
    let found: { from: number; to: number } | null = null;
    syntaxTree(state).iterate({
        from: line.from,
        to: line.to,
        enter(node) {
            if (found || node.name !== "Image") {
                return undefined;
            }
            const picture = pictureAt(state, node.from, node.to);
            if (picture) {
                found = { from: node.from, to: picture.to };
            }
            return false;
        }
    });
    if (!found) {
        return null;
    }
    const picture: { from: number; to: number } = found;
    const before = state.doc.sliceString(line.from, picture.from).trim();
    const after = state.doc.sliceString(picture.to, line.to).trim();
    return before === "" && after === "" ? picture : null;
}

/**
 * Clicking beside a picture selects it (§7.1), which is what a caret is for a picture.
 *
 * A caret cannot go *inside* an object, so for the things this editor draws as objects "selected" is
 * what "the cursor is here" means — `embed-select.ts` says the same about cards at length. A picture
 * had no such state: clicking level with one put the caret on its line, live preview did what it is
 * supposed to do and showed `![alt](url){width=200}`, and the answer to reaching for a picture was
 * the picture disappearing.
 *
 * The selection is the picture's own range, so nothing new has to know about it — Backspace deletes
 * it, typing replaces it, an arrow key collapses off it and reveals the source, which is right,
 * because that is somebody moving into the text. The one piece that does know is the branch in
 * `decorate` that keeps the picture drawn while it is covered.
 *
 * Presses **on** the picture are left alone: that gesture already means "open this" (`ImageWidget`),
 * and the resize handle inside the same box means "drag me".
 */
function pictureSelection(): Extension {
    return EditorView.domEventHandlers({
        mousedown(event, view) {
            const target = event.target;
            if (
                event.button !== 0 ||
                (target instanceof Element && target.closest(".cm-note-image, .cm-note-image-box"))
            ) {
                return false;
            }
            const at = view.posAtCoords({ x: event.clientX, y: event.clientY });
            if (at === null) {
                return false;
            }
            const picture = lonePicture(view.state, view.state.doc.lineAt(at));
            if (!picture) {
                return false;
            }
            event.preventDefault();
            view.dispatch({ selection: EditorSelection.range(picture.from, picture.to) });
            view.focus();
            return true;
        }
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

/**
 * Where the inline pass puts what it makes, and the reason it is not just an array.
 *
 * Two kinds of decoration come out of one walk and only one of them is **atomic** — a range the caret
 * steps over in a single press because what is on screen is one object rather than the characters
 * behind it. A replaced marker, a checkbox, a bullet, an embedded chip: those are atomic. A *styled*
 * span is not, and that is the distinction this exists to keep: `**bold**` and `` `code` `` are
 * ordinary text that happens to be drawn heavier, so an arrow key has to walk through them a letter
 * at a time like everywhere else.
 *
 * Handing the whole decoration set to `atomicRanges` — which is what this used to do — made every
 * emphasis, every code span and every link one indivisible lump, and pressing → in a sentence with a
 * bold word in it jumped from one side of the word to the other.
 */
interface Sink {
    /** Draws something. The text underneath is still text as far as the caret is concerned. */
    style(range: Range<Decoration>): void;
    /** Stands in for the source it covers: one object on screen, one keypress to cross. */
    solid(range: Range<Decoration>): void;
}

interface InlinePass {
    decorations: DecorationSet;
    atomic: DecorationSet;
}

function buildInline(view: EditorView, options: LivePreviewOptions): InlinePass {
    const decorations: Range<Decoration>[] = [];
    const atomic: Range<Decoration>[] = [];
    const sink: Sink = {
        style: (range) => decorations.push(range),
        solid: (range) => {
            decorations.push(range);
            atomic.push(range);
        }
    };
    const state = view.state;

    for (const { from, to } of view.visibleRanges) {
        syntaxTree(state).iterate({
            from,
            to,
            enter: (node) => decorate(node, state, sink, options)
        });
    }

    // Sorted on our behalf: the tree is walked in document order but a parent's line decoration and
    // a child's replacement can start at the same offset, and getting that order wrong by hand is a
    // silent corruption rather than an error.
    return { decorations: Decoration.set(decorations, true), atomic: Decoration.set(atomic, true) };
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
    // A reference is a badge, and a badge on a line of its own is still a badge — never a block card.
    if (!ref || ref.mode === "link" || !embedIsBlock(node, state)) {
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

/** How one kind of node is decorated. `false` stops the walk descending into it. */
type NodeDecorator = (
    node: SyntaxNodeRef,
    state: EditorState,
    out: Sink,
    options: LivePreviewOptions
) => boolean | void;

/** The quote bar on every line of a blockquote. */
function decorateBlockquote(node: SyntaxNodeRef, state: EditorState, out: Sink): void {
    for (let pos = node.from; pos <= node.to;) {
        const line = state.doc.lineAt(pos);
        // The bar stands in for the `>` marks. While they are showing it would be saying the
        // same thing twice, and the indent it comes with shifts the source sideways.
        const active = lineIsActive(state, line.from);
        out.style(
            Decoration.line({ class: active ? "cm-note-quote cm-note-quote-source" : "cm-note-quote" }).range(line.from)
        );
        pos = line.to + 1;
    }
}

/** A fenced code block: a line class on every line, its fences, and nothing inside it. */
function decorateFencedCode(node: SyntaxNodeRef, state: EditorState, out: Sink): boolean {
    const first = state.doc.lineAt(node.from).number;
    const last = state.doc.lineAt(node.to).number;
    // A collapsed fence keeps its line — the document still has one there — but not its height:
    // it becomes the block's padding instead of a blank row of code. Revealed, it is a line of
    // source like any other.
    const collapsed = !lineIsActive(state, node.from);
    // Whether the header will have anything to *say*. The strip above the first line of code is
    // there to hold the language, and only the language — the copy button floats over the code,
    // the way the rendered block's does. So a fence written as a bare ``` reserves nothing, and
    // its block starts where a rendered one starts.
    const labelled = codeInfo(node, state).length > 0;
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
        if (collapsed && number === first && labelled) {
            classes.push("cm-note-code-labelled");
        }
        out.style(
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

/** A picture drawn in place of its markdown, unless somebody is editing its line. */
function decorateImage(node: SyntaxNodeRef, state: EditorState, out: Sink): boolean | void {
    const picture = pictureAt(state, node.from, node.to);
    if (picture) {
        // A picture that is **selected** stays a picture. Standing on an object is what a caret is
        // for something the caret cannot sit inside — it is how a card behaves two branches above
        // — and revealing the source under a selected picture would answer "select this" by taking
        // the picture away. Any other reason for the line to be active still shows the markup:
        // that is somebody editing the line, which is what the source is for.
        const selected = wholeOf(state, node.from, picture.to);
        if (selected || !lineIsActive(state, node.from)) {
            out.solid(
                Decoration.replace({
                    widget: new ImageWidget(picture.src, picture.alt, picture.width, selected)
                }).range(node.from, picture.to)
            );
            return false;
        }
    }
}

/** A list item's marker: a task's grip, a bullet, or the number an ordered item shows. */
function decorateListMark(node: SyntaxNodeRef, state: EditorState, out: Sink): void {
    if (lineIsActive(state, node.from)) {
        return;
    }
    // `ListItem(ListMark, Task(TaskMarker, …))` — a task item's marker is a checkbox, and GFM
    // renders those lists without a bullet (`list-style: none`). Showing both is the markdown
    // leaking through: the `-` is list syntax, not content, and the checkbox already says
    // "item". Its slot becomes the drag grip instead — see `task-drag.ts`.
    if (node.node.nextSibling?.name === "Task") {
        out.solid(Decoration.replace({ widget: new TaskHandleWidget() }).range(node.from, node.to));
        return;
    }
    if (node.node.parent?.parent?.name === "BulletList") {
        out.solid(Decoration.replace({ widget: new BulletWidget() }).range(node.from, node.to));
        return;
    }
    if (node.node.parent?.parent?.name === "OrderedList") {
        const label = orderedLabel(node, state);
        if (label !== null) {
            out.solid(Decoration.replace({ widget: new OrderedMarkWidget(label) }).range(node.from, node.to));
        }
    }
}

/** A task's `[ ]` drawn as a checkbox off the line being edited. */
function decorateTaskMarker(node: SyntaxNodeRef, state: EditorState, out: Sink): void {
    if (!lineIsActive(state, node.from)) {
        const checked = state.doc.sliceString(node.from, node.to).toLowerCase().includes("x");
        out.solid(Decoration.replace({ widget: new CheckboxWidget(checked) }).range(node.from, node.to));
    }
}

/** An emoji shortcode drawn as its character. */
function decorateEmoji(node: SyntaxNodeRef, state: EditorState, out: Sink): void {
    // The character everywhere but the line being edited, which shows the shortcode — you have to
    // be able to see `:tada:` to change it to `:rocket:`.
    const emoji = lineIsActive(state, node.from) ? undefined : emojiNamed(state.doc.sliceString(node.from, node.to));
    if (emoji) {
        out.solid(Decoration.replace({ widget: new EmojiWidget(emoji.char, emoji.name) }).range(node.from, node.to));
    }
}

/** A timestamp drawn as words. */
function decorateTimestamp(node: SyntaxNodeRef, state: EditorState, out: Sink): void {
    // The same bargain as the emoji: the source on the line being edited, the words everywhere else.
    const match = lineIsActive(state, node.from) ? null : matchTimestamp(state.doc.sliceString(node.from, node.to));
    if (match) {
        out.solid(
            Decoration.replace({ widget: new TimestampWidget(match.time, match.format, match.to) }).range(
                node.from,
                node.to
            )
        );
    }
}

/**
 * The nodes with a decorator of their own, by name. Each of them is answered entirely by it: none
 * falls through to the inline rules in {@link decorateInline}.
 */
const NODE_DECORATORS = new Map<string, NodeDecorator>([
    ["Blockquote", decorateBlockquote],
    ["FencedCode", decorateFencedCode],
    // A rule is replaced wholesale by the block field; decorating its insides would be decorating
    // something nobody can see, and a line decoration inside a replaced block is a conflict rather
    // than a no-op.
    ["HorizontalRule", () => false],
    ["Embed", inlineEmbed],
    ["Image", decorateImage],
    ["ListMark", decorateListMark],
    ["TaskMarker", decorateTaskMarker],
    ["Emoji", decorateEmoji],
    ["Timestamp", decorateTimestamp]
]);

/** Decorates one node of the visible tree; `false` stops the walk descending into it. */
function decorate(node: SyntaxNodeRef, state: EditorState, out: Sink, options: LivePreviewOptions): boolean | void {
    const name = node.name;

    const headingLevel = HEADING_LEVELS.indexOf(name);
    if (headingLevel >= 0) {
        out.style(Decoration.line({ class: `cm-note-heading cm-note-h${headingLevel + 1}` }).range(node.from));
        return;
    }

    const own = NODE_DECORATORS.get(name);
    if (own) {
        return own(node, state, out, options);
    }
    return decorateInline(node, state, out, options);
}

/** Links, container references, inline styles and the markup that hides off the active line. */
function decorateInline(
    node: SyntaxNodeRef,
    state: EditorState,
    out: Sink,
    options: LivePreviewOptions
): boolean | void {
    const name = node.name;
    // Every shape a container reference can be written in, before any of them is drawn as a URL.
    if (
        (name === "Link" || name === "Autolink") &&
        containerLink(node, node.node.getChild("URL"), state, out, options)
    ) {
        return false;
    }
    if (name === "URL" && spelledOut(node) && containerLink(node, node, state, out, options)) {
        return false;
    }

    const inlineClass = INLINE_CLASSES[name];
    if (inlineClass) {
        out.style(Decoration.mark({ class: inlineClass }).range(node.from, node.to));
        return;
    }

    if (name === "URL" && spelledOut(node)) {
        // **A URL that is its own text stays on screen** (ADR 0176). `HIDDEN_MARKS` hides the `URL` of
        // a `[label](…)`, where the label is what the reader sees instead — but a bare
        // `https://example.com/x`, which GFM linkifies into a lone `URL` node under the paragraph, has
        // no label to fall back to, so hiding it left a gap: `Bare https://example.com/x here.` drew
        // as `Bare  here.` The `<https://…>` form is the same thing with delimiters and was already
        // spared; this is the case nobody had met, and every bare URL in every document was invisible.
        //
        // Styled like the other two, because it is the same thing: a link whose text is where it goes.
        out.style(Decoration.mark({ class: "cm-note-link" }).range(node.from, node.to));
        return;
    }

    if (HIDDEN_MARKS.has(name) && !lineIsActive(state, node.from)) {
        // A link's label stays, its `](https://…)` tail goes. That is the whole of what distinguishes
        // a rendered link from its source, and it falls out of hiding the marks rather than needing a
        // rule of its own.
        // Atomic: a hidden marker is nothing on screen, so a caret that could stop inside it would
        // stop somewhere that does not exist. One press crosses `**`, and the letters after it are
        // walked one at a time like any others.
        out.solid(hiddenMark.range(node.from, hideTo(state, name, node)));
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
 * The language written after a block's opening fence, trimmed; empty when there is none.
 *
 * Read in one place because two decorations depend on it and they have to agree: the header widget
 * shows it, and the opening line reserves the strip it shows it *in*. A block that reserved the strip
 * and then had nothing to put there is the empty band this exists to prevent.
 */
function codeInfo(node: SyntaxNodeRef, state: EditorState): string {
    for (let child = node.node.firstChild; child; child = child.nextSibling) {
        if (child.name === "CodeInfo") {
            return state.doc.sliceString(child.from, child.to).trim();
        }
    }
    return "";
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
function fences(node: SyntaxNodeRef, state: EditorState, out: Sink): void {
    const marks: { from: number; to: number }[] = [];
    for (let child = node.node.firstChild; child; child = child.nextSibling) {
        if (child.name === "CodeMark") {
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
        out.solid(
            Decoration.replace({ widget: new CodeBlockHeaderWidget(codeInfo(node, state), body) }).range(
                open.from,
                open.to
            )
        );
    }

    if (close && close.number !== open.number && !lineIsActive(state, close.from)) {
        out.solid(hiddenMark.range(close.from, close.to));
    }
}

/**
 * A markdown link to a container in this instance, drawn as the **badge** it names (ADR 0176).
 *
 * `[Trip plan](/c/019ff…)` is a reference written in markdown's spelling rather than the product's.
 * It reaches a page by every road that does not go through the editor's own gestures: a `/c/` URL
 * pasted out of the address bar, a mirrored message whose embed left the building as a link (ADR
 * 0025), a mail quoting one back, and — for one day, until ADR 0176 — the agent, which ADR 0159 told
 * to write links instead of references into documents. Drawn as a link, every one of those reads as
 * "some underlined text that goes somewhere", which is what was reported on 2026-09-16: *"I have
 * links (underlined text) that go to some container in the system, I do not want that, I want these
 * badges instead."*
 *
 * `render/nodes.ts` has drawn them as badges since the day it learnt about `/c/`, so the two
 * renderers disagreed: the same page was a badge when read and an underline when edited.
 *
 * **Always a reference, never a block card**, which is the one place this deliberately differs from
 * the rendered view. There, a link alone in a paragraph becomes a full embed. Here it must not: a
 * page holding a lone link to *itself* would mount itself for ever, and unlike `!embed[…]` — which
 * `canEmbed` is asked about before it is ever written — a link can be typed, pasted, or arrive in a
 * mirrored message with nobody to ask. A badge mounts nothing and may point anywhere, which is
 * exactly why §7.1 gives the reference that licence.
 *
 * **The source comes back on the line being edited**, like a picture's and an emoji's and unlike an
 * embed's. A link has a label somebody wrote and may want to change; `!embed[…]{mode=link}` is a uuid
 * nobody types. That is the same rule this file applies everywhere else, and it is why the link is
 * still editable at all.
 */
/**
 * Whether a `URL` node is the text the reader sees, rather than the tail of something with a label.
 *
 * `[label](url)` and `![alt](url)` put the URL behind something else, and hiding it is what makes
 * them render. Everywhere else — a bare URL that GFM linkified, the `<…>` form — the URL *is* the
 * content, and hiding it hides the whole thing.
 */
function spelledOut(node: SyntaxNodeRef): boolean {
    const parent = node.node.parent?.name;
    return parent !== "Link" && parent !== "Image";
}

function containerLink(
    node: SyntaxNodeRef,
    url: { from: number; to: number } | null,
    state: EditorState,
    out: Sink,
    options: LivePreviewOptions
): boolean {
    if (!url || lineIsActive(state, node.from)) {
        return false;
    }
    const containerId = containerIdOfLink(state.doc.sliceString(url.from, url.to));
    if (!containerId) {
        return false;
    }
    out.solid(
        Decoration.replace({ widget: new EmbedWidget({ containerId, mode: "link" }, options.embed, false) }).range(
            node.from,
            node.to
        )
    );
    return true;
}

function inlineEmbed(node: SyntaxNodeRef, state: EditorState, out: Sink, options: LivePreviewOptions): boolean {
    const source = state.doc.sliceString(node.from, node.to);
    // A block embed belongs to the state field; this is the one sitting inside a sentence — and a
    // reference, which is inline wherever it was written.
    if (embedIsBlock(node, state) && decodeEmbed(source)?.mode !== "link") {
        return false;
    }
    const ref = decodeEmbed(source);
    if (!ref) {
        return false;
    }
    out.solid(Decoration.replace({ widget: new EmbedWidget(ref, options.embed, false) }).range(node.from, node.to));
    return false;
}
