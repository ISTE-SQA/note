import { decodeEmbed, encodeEmbed, type EmbedMode } from "@note/editor-model";
import type { ContainerContext, DocumentHandle } from "@note/plugin-api";
import { CONTAINER_DRAG_TYPE, decodeContainerDrag, type ContainerDrag } from "@note/protocol";
import {
    Prec,
    StateEffect,
    StateField,
    type EditorState,
    type Extension,
    type TransactionSpec
} from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType } from "@codemirror/view";
import { placeholderHeld } from "./placeholder-hold.js";
import { blockDropLine, blockDropLineOf, insertionLineAt, insertionPosFor, showBlockDropLine } from "./block-drop.js";
import { draggingABlock } from "./block-drag.js";
import { blockRuleOnCards } from "./block-rule.js";
import { dropPointAt } from "./drop-caret.js";
import type { SlashCommand, SlashResult } from "./slash.js";
import { CONTENT } from "./collab.js";
import { primeEmbed } from "./widgets.js";

/**
 * The two ways another container gets into text: the slash menu, and dragging one in (§7.1).
 *
 * This lives with the editor rather than with the document plugin because there are three editors
 * now. A document is one; a **mail reply** and a **chat message** are the other two, and they had
 * neither — the composer was the same CodeMirror over the same markdown, with nothing that could put
 * a container in it and nothing that would draw one if it were there. Whatever `!embed[…]` reached
 * them (pasted, written by the agent, quoted from a mail that had one) rendered as the words
 * "Embedded container".
 *
 * Both gestures produce the same thing — `!embed[<id>]` in the source — which is the whole benefit of
 * ADR 0001's decision to keep embeds in the text: there is no second structure to keep in step, and
 * an embed that arrives by drag is indistinguishable from one that arrives by paste. What a *message*
 * does with it on the way out is the sending plugin's business (`outbound.ts`).
 */

export interface ContainerCommandOptions {
    /**
     * The container whose text is being edited, when it is not the one the plugin was mounted for.
     *
     * A page is its own editor and needs none of this. A **draft** does: a reply is drawn inside the
     * conversation it belongs to, so `ctx` is the thread, while the text is the draft's. Everything
     * that asks "where does this container go" — the parent of a new table, whether an embed would
     * close a ring, which container to leave out of the search results — means the draft.
     */
    containerId?: string;
}

/**
 * The slash command that makes a **table** where the caret is.
 *
 * It cannot live in the editor's own list with the headings and the divider, because those insert
 * text and this one creates a *container* — so it needs a context. It is here rather than in the
 * document plugin because a mail reply and a chat message want it just as much: "I'll send you the
 * numbers" is a table, and having to leave the reply, make one on a page and drag it back in is the
 * kind of detour that ends in somebody pasting tab-separated text.
 */
export function tableCommand(ctx: ContainerContext, options: ContainerCommandOptions = {}): SlashCommand {
    return {
        id: "table",
        label: "Table",
        keywords: ["grid", "rows", "columns"],
        /**
         * The container is a child of whatever holds the text, so it is carried along by the tree — a
         * table has no life of its own away from the thing it was made on, and leaving it at the root
         * would fill the sidebar with orphans named "Table".
         */
        async apply(view, from, to) {
            await make(view, from, to);
        },
        /** `config.rows` and `config.columns` are what the table reads when it first fills itself. */
        async sized(view, from, to, size) {
            await make(view, from, to, { rows: size.rows, columns: size.columns });
        }
    };

    async function make(view: EditorView, from: number, to: number, config?: Record<string, unknown>): Promise<void> {
        view.dispatch({ changes: { from, to, insert: "" }, selection: { anchor: from } });
        const container = await ctx.containers.create({
            type: "table",
            parentId: options.containerId ?? ctx.containerId,
            title: "Table",
            ...(config ? { config } : {})
        });
        // Where it was asked for, as it always was; clamped in case the page got shorter meanwhile.
        const at = Math.min(from, view.state.doc.length);
        view.dispatch(cardAtCaret(view.state, at, at, encodeEmbed({ containerId: container.id, mode: "embed" })));
        view.focus();
    }
}

/** "Embed a container" and "Reference a container", for any editor with a context behind it. */
export function containerCommands(ctx: ContainerContext, options: ContainerCommandOptions = {}): SlashCommand[] {
    const into = options.containerId ?? ctx.containerId;
    return [
        {
            id: "embed",
            label: "Embed a container",
            detail: "type to search",
            keywords: ["insert", "container", "table", "document"],
            /**
             * Bare `/embed` still opens the picker — sometimes you know the container by where it is
             * rather than by its name, and the picker is a tree. Typing after it searches instead,
             * inline in the same menu, which is the common case (see {@link SlashCommand.search}).
             */
            async apply(view, from, to) {
                // Cleared first: the picker is a modal, and leaving `/embed` on screen behind it
                // looks like the command failed.
                view.dispatch({ changes: { from, to, insert: "" }, selection: { anchor: from } });
                const containerId = await ctx.ui.pickContainer({ title: "Embed a container" });
                if (containerId) {
                    await insertRef(ctx, into, view, from, from, containerId, "embed");
                }
            },
            search: (query) => findContainers(ctx, into, query, "embed"),
            insert: (view, from, to, containerId) => insertRef(ctx, into, view, from, to, containerId, "embed")
        },
        {
            id: "reference",
            label: "Reference a container",
            detail: "type to search",
            keywords: ["link", "mention", "badge", "@"],
            async apply(view, from, to) {
                view.dispatch({ changes: { from, to, insert: "" }, selection: { anchor: from } });
                const containerId = await ctx.ui.pickContainer({ title: "Reference a container" });
                if (containerId) {
                    await insertRef(ctx, into, view, from, from, containerId, "link");
                }
            },
            search: (query) => findContainers(ctx, into, query, "link"),
            insert: (view, from, to, containerId) => insertRef(ctx, into, view, from, to, containerId, "link")
        },
        {
            id: "upload",
            label: "Upload a file",
            keywords: ["attach", "file", "image", "photo", "picture", "video", "movie", "clip"],
            /**
             * The system's file chooser — on a phone, the one that also offers the camera and the
             * photos — and then exactly what a paste of those files does: a `file` container each,
             * embedded where the caret is, which is held while the bytes travel (`takeFiles`).
             */
            apply(view, from, to) {
                view.dispatch({ changes: { from, to, insert: "" }, selection: { anchor: from } });
                chooseFiles((files) => {
                    // The held landing points live in a field `containerDrop` installs; an editor
                    // given the commands without the drop handler gets it here, the first time.
                    if (!view.state.field(pendingPastes, false)) {
                        view.dispatch({ effects: StateEffect.appendConfig.of(pendingPastes) });
                    }
                    takeFiles(ctx, into, view, view.state.selection.main.head, files);
                });
            }
        }
    ];
}

/**
 * Opens the system's file chooser and hands over what was chosen. Must run inside the gesture that
 * asked for it — a chooser opened from anywhere else is refused by the browser without a word.
 */
function chooseFiles(take: (files: File[]) => void): void {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.addEventListener(
        "change",
        () => {
            const files = [...(input.files ?? [])];
            if (files.length > 0) {
                take(files);
            }
        },
        { once: true }
    );
    input.click();
}

/**
 * The results behind `/embed …` and `/reference …`.
 *
 * The two differ only in what picking one writes: an embed renders the container where it stands, a
 * reference is a badge naming it (§7.1). Both are `!embed[…]` in the source — one syntax, one
 * backlink table, one thing for the server to mirror.
 */
async function findContainers(
    ctx: ContainerContext,
    into: string,
    query: string,
    mode: EmbedMode
): Promise<SlashResult[]> {
    const hits = await ctx.containers.search(query, { limit: 8 });
    return hits
        .filter((hit) => hit.id !== into)
        .map((hit) => ({
            id: hit.id,
            label: hit.title || "Untitled",
            detail: hit.type,
            apply: (view: EditorView, from: number, to: number) => insertRef(ctx, into, view, from, to, hit.id, mode)
        }));
}

/**
 * The mode an embed of `containerId` may actually be written in.
 *
 * `embed` is a request, not a guarantee. An embed mounts what it points at, so a ring of them —
 * a document embedding a table whose cell embeds that document — has no bottom and mounts containers
 * until the tab dies. The platform holds the embed graph and answers whether this one closes a ring;
 * when it does, the insertion becomes a **link**, which renders as a badge naming the container and
 * mounts nothing, so it may point anywhere at all.
 *
 * Downgrading rather than refusing is deliberate. The gesture was "put this container here", and a
 * badge that opens it is a smaller version of that; a refusal is nothing, plus a message explaining
 * that nothing happened.
 */
async function resolveMode(
    ctx: ContainerContext,
    into: string,
    containerId: string,
    mode: EmbedMode
): Promise<EmbedMode> {
    if (mode === "link" || (await ctx.containers.canEmbed(into, containerId))) {
        return mode;
    }
    ctx.ui.toast("Added as a reference instead", {
        kind: "info",
        description: "Embedding this container here would put the page inside itself."
    });
    return "link";
}

async function insertRef(
    ctx: ContainerContext,
    into: string,
    view: EditorView,
    from: number,
    to: number,
    containerId: string,
    requested: EmbedMode
): Promise<void> {
    const mode = await resolveMode(ctx, into, containerId, requested);
    const encoded = encodeEmbed({ containerId, mode });
    if (mode === "embed") {
        view.dispatch(cardAtCaret(view.state, from, to, encoded));
    } else {
        // A reference is a word and stays in the sentence it was typed into.
        const text = `${encoded} `;
        view.dispatch({
            changes: { from, to, insert: text },
            selection: { anchor: from + text.length },
            scrollIntoView: true
        });
    }
    view.focus();
}

/**
 * **A card made at the caret goes on a line of its own** — this one when there is nothing on it or
 * the caret is at its start, and otherwise the line *after* it, with the line it was asked from left
 * whole (2026-10-02).
 *
 * It used to be written at the caret, so a table or an embed asked for at the end of a sentence was
 * spliced onto that sentence's line — and an embed that shares its line with text is not a card at
 * all, it is a reference with the sentence in front of it. Splitting the sentence at the caret
 * instead would keep the card a card and cut somebody's paragraph in two because of where they had
 * last clicked. After an existing line it gets an empty line under it, so there is somewhere to go on
 * writing. `from`–`to` is what the command replaces: the `/table` typed to ask for it.
 */
export function cardAtCaret(state: EditorState, from: number, to: number, encoded: string): TransactionSpec {
    const line = state.doc.lineAt(from);
    const before = line.text.slice(0, from - line.from);
    const after = state.sliceDoc(to, line.to);
    if (before.trim() === "") {
        // Nothing in front of it on this line: the card takes the line's start and pushes the rest of
        // it — if any — down onto the next.
        const text = `${encoded}\n`;
        return {
            changes: { from: line.from, to, insert: text },
            selection: { anchor: line.from + text.length },
            scrollIntoView: true
        };
    }
    const text = `\n${encoded}\n`;
    return {
        changes: [
            { from, to, insert: "" },
            { from: line.to, insert: text }
        ],
        selection: { anchor: from + after.length + text.length },
        scrollIntoView: true
    };
}

/**
 * Writing the embed, once, for every way of arriving at a position.
 *
 * An embed is a **block**: it goes on a line of its own rather than into the middle of a sentence,
 * which is also what makes the live-preview widget render full width. A reference is a word, and
 * belongs in the sentence it was dropped into — so it takes the position exactly as given, with
 * nothing but a space after it.
 */
async function placeEmbed(
    ctx: ContainerContext,
    into: string,
    view: EditorView,
    aimedAt: number,
    containerId: string,
    requested: EmbedMode,
    insertLine?: number | null,
    options: { fresh?: boolean } = {}
): Promise<void> {
    const mode = options.fresh ? requested : await resolveMode(ctx, into, containerId, requested);
    // A block lands **between** blocks, which is what the rule drawn during the drag promised: at the
    // start of the line it was drawn above, or at the end of the document when it was drawn under the
    // last one. It used to land at the exact character under the pointer and open a `\n` in front of
    // itself, so a drop aimed at the middle of a sentence cut the sentence in half — and the caret on
    // offer at the time said so, which is why both were wrong together (ADR 0012).
    //
    // `insertLine` is absent for a caller with no pointer (the slash menu, `appendEmbedToEditor`) and
    // for a **reference**, which is a word and belongs exactly where it was aimed.
    if (mode === "embed" && insertLine != null) {
        const from = insertionPosFor(view.state, insertLine);
        const landing = view.state.doc.lineAt(from);
        const atEnd = from === view.state.doc.length;
        // **An empty editor is a line the embed can have.** Landing in one used to write the embed
        // *and* a newline, so an empty table cell went from one blank line to an embed with a blank
        // line under it — a cell half again as tall as it needs to be, for nothing (reported
        // 2026-08-27). Filling it is what "put it here" means when there is nothing here.
        //
        // **The whole editor, not merely an empty line**, and the difference is not a nicety. Every
        // page ends in a blank line, because that is where the caret waits; a drop aimed at the middle
        // of a short document lands on it. Consuming that line leaves a page whose last block is an
        // embed with nowhere to type after it — and the next drop, aimed at the same middle, lands on
        // the *card* and splices its `!embed[…]` in half, which reads as the first embed vanishing.
        // Both showed up in `e2e/documents.spec.ts` and neither is what the report was about.
        if (view.state.doc.length === 0) {
            const text = encodeEmbed({ containerId, mode });
            view.dispatch({
                changes: { from: landing.from, to: landing.to, insert: text },
                selection: { anchor: landing.from + text.length },
                scrollIntoView: true
            });
            return;
        }
        // Before a line that has something on it, the embed takes the line and pushes that one down —
        // no trailing newline, because the blank line it leaves is the one it pushed.
        //
        // **At the end there is nothing to push**, and that is not a symmetry this can keep. A block
        // dropped under the last paragraph of a page used to arrive as the new last line, so there was
        // nowhere left to type: clicking below the card put the caret *on the card's own line*, and
        // the next thing typed went inside `!embed[…]`. A reference dropped there spliced the markup
        // in half and the first embed appeared to vanish. Both are in `e2e/documents.spec.ts`, and
        // both are the same missing line.
        const embed = encodeEmbed({ containerId, mode });
        const text = atEnd ? `\n${embed}\n` : `${embed}\n`;
        view.dispatch({
            changes: { from, insert: text },
            selection: { anchor: from + text.length },
            scrollIntoView: true
        });
        return;
    }
    /*
     * The pointerless path — the slash menu, `appendEmbedToEditor` — and every **reference**, which is
     * a word and belongs exactly where it was aimed.
     *
     * Unless where it was aimed is inside another embed. A block embed is one line of source drawn as
     * a card the height of a page, so a pointer anywhere on that card resolves to a position *inside*
     * `!embed[…]{mode=embed}`. Writing there does not put a badge on the card: it appends to the line,
     * the line stops being a lone embed, and the card silently becomes an inline reference — which
     * reads as the first embed vanishing the moment a second thing is dropped near it. Measured on
     * 2026-08-27 as a document going from one block and no lines to no blocks and one line of `" "`.
     *
     * A card is not a place inside a sentence, so the word goes on the line after it — which is what
     * the newline is for, and why it is not the `mode === "embed"` prefix below. That one is about a
     * *paragraph* being cut in half, and this is about markup being cut in half.
     */
    const aimed = view.state.doc.lineAt(aimedAt);
    const onACard = decodeEmbed(aimed.text) !== null;
    const at = onACard ? aimed.to : aimedAt;
    const line = view.state.doc.lineAt(at);
    const prefix = onACard || (mode === "embed" && line.text.slice(0, at - line.from).trim() !== "") ? "\n" : "";
    const suffix = mode === "embed" ? "\n" : " ";
    const text = `${prefix}${encodeEmbed({ containerId, mode })}${suffix}`;
    view.dispatch({
        changes: { from: at, insert: text },
        selection: { anchor: at + text.length },
        scrollIntoView: true
    });
}

/**
 * A container dropped on a **box the host drew around an editor**, rather than on the text in it.
 *
 * {@link containerDrop} listens on the editor, which is the right target everywhere the editor is
 * what you can see. A table cell is not: a row is as tall as its tallest cell, so a cell holding one
 * word in a row holding an embedded page is thirty pixels of editor at the top of two hundred and
 * fifty pixels of cell. Aiming at the middle of it — which is where anybody aims — landed on the
 * `<td>`, where nothing was listening, and the shell's pane took the drag it had been given back and
 * opened the container in a tab.
 *
 * The end of the text rather than the drop point, for the reason {@link appendEmbed} gives: outside
 * the text there is no insertion point, and the end is where the next thing typed would go.
 *
 * Dispatched through the **view** and not written to the CRDT, which is the difference from
 * `appendEmbed` and the reason both exist: an editor is on screen here, and a splice made behind one
 * is a splice its binding treats as its own and never applies back (see `MailDraft.accept`).
 */
export async function appendEmbedToEditor(
    ctx: ContainerContext,
    view: EditorView,
    containerId: string,
    requested: EmbedMode,
    options: ContainerCommandOptions = {}
): Promise<void> {
    await placeEmbed(ctx, options.containerId ?? ctx.containerId, view, view.state.doc.length, containerId, requested);
    view.focus();
}

/**
 * A block that has been taken by another editor, so the editor it came from can let it go (ADR 0012).
 *
 * The event travels on `document`, for the reason ADR 0012 gives about `note-text-taken`: the two
 * editors may be in different plugin bundles with different copies of this module, so a shared
 * registry would be two objects and a direct call impossible. A DOM event needs neither.
 *
 * `into` is the receiving editor's own element, and it is what makes the move **stay inside one page**.
 */
const BLOCK_TAKEN = "note-block-taken";

interface BlockTaken {
    documentId: string;
    from: number;
    to: number;
    /** The drag this was, so the editor holding the block can be sure the drag was its own. */
    dragId: string | undefined;
    into: Node;
}

/**
 * The **outermost shadow root** a node is drawn in, which is the surface a tab put on screen.
 *
 * Every container the shell mounts gets a root of its own (`ContainerHost`), and an embedded one is a
 * root inside that root. So climbing out of them all and keeping the last stops at the page — for the
 * page's own text, for a table embedded in it, for a cell of that table, and for a document embedded
 * in one of those cells. A table opened as a tab of its own has no page above it, and the last root is
 * the table's, which is right for the same reason: it is the whole of what is on screen there.
 *
 * Null for an editor the shell mounts without a container around it, where the fallback below decides.
 */
function surfaceOf(node: Node): ShadowRoot | null {
    let current: Node | null = node;
    let outermost: ShadowRoot | null = null;
    while (current) {
        if (current instanceof ShadowRoot) {
            outermost = current;
            current = current.host;
            continue;
        }
        current = current.parentNode;
    }
    return outermost;
}

/**
 * Whether these two editors are on the same page, which is the whole of what makes a block **move**
 * rather than be embedded a second time (ADR 0012).
 *
 * The surface is the question, and it took two goes to ask it. `Node.contains` stops at a shadow
 * boundary, so the plain test answers no for a table cell that is visibly in the middle of the page;
 * climbing out by each root's host fixed that, and left one case behind — **two cells of one table**,
 * which are siblings in a single root and contain each other in neither direction. Measured on
 * 2026-08-28: a card dragged from one cell to another arrived in the second and stayed in the first.
 *
 * Comparing the surface answers all three at once, and keeps the refusal that matters: two documents
 * in two panes are two surfaces, so a block dropped there embeds and the original stays where it is.
 *
 * The containment test remains underneath for the editors that are in no shadow root at all — a
 * composer the shell mounts directly — where "the same surface" would otherwise be "the document",
 * which is everything.
 */
export function sharesAPage(a: Node, b: Node): boolean {
    const surface = surfaceOf(a);
    if (surface && surface === surfaceOf(b)) {
        return true;
    }
    const reaches = (ancestor: Node, node: Node): boolean => {
        let current: Node | null = node;
        while (current) {
            if (ancestor.contains(current)) {
                return true;
            }
            const root = current.getRootNode();
            current = root instanceof ShadowRoot ? root.host : null;
        }
        return false;
    };
    return reaches(a, b) || reaches(b, a);
}

/**
 * What a drop is carrying, read **while the drop is being handled** and not a moment later.
 *
 * `dataTransfer`'s store is readable only during the `drop` event's own dispatch; once the handler has
 * returned — and an `await` is enough — `getData` answers the empty string, with no error to say why.
 * A target that embeds the container first and announces afterwards (which is what
 * {@link announceBlockTaken} is for, and what a drop must do — see `containerDrop`) therefore has to
 * take the payload out of the event before it starts waiting, and hold on to it.
 */
export function draggedContainer(event: DragEvent): ContainerDrag | undefined {
    const data = event.dataTransfer?.getData(CONTAINER_DRAG_TYPE);
    return data ? decodeContainerDrag(data) : undefined;
}

/**
 * Says that this editor has taken a block, so the one holding it can delete it.
 *
 * Called by every target that accepts a container drag of a block — the editor's own drop, and the
 * table cell's, which draws a box bigger than the editor in it and answers for the space around it.
 */
export function announceBlockTaken(drag: ContainerDrag, into: Node): void {
    if (drag.origin !== "block" || !drag.block) {
        return;
    }
    document.dispatchEvent(
        new CustomEvent<BlockTaken>(BLOCK_TAKEN, {
            detail: {
                documentId: drag.block.documentId,
                from: drag.block.from,
                to: drag.block.to,
                dragId: drag.block.dragId,
                into
            }
        })
    );
}

/**
 * The other half: this editor gives the block up, if it was this editor's and it went somewhere on
 * this page.
 *
 * **Whole lines.** The range names the block's source — an embed's line, a heading and its section —
 * and leaving the newline behind would leave a blank line where the card was, which is not what
 * "moved" looks like.
 */
function blockMoveSource(documentId: string): Extension {
    return ViewPlugin.define((view) => {
        /**
         * The block this editor is holding in the air, if any.
         *
         * **The id is not enough to say which editor.** Every cell of a table is given the *table's*
         * container id (`TableView`'s `here`), so a `documentId` match names all of them at once — and
         * on 2026-08-27 that emptied a cell nobody had touched: dragging an embed out of one cell
         * deleted the same line range from every other cell in the table, so a cell reading
         * "test test test" lost its text to a drag that happened two columns away. The editor that
         * started the drag is the only one that may give anything up, and this is how it knows it did.
         *
         * Listened for on `view.dom` rather than on the content, so it runs after the handler that
         * fills `dataTransfer` — an editor's own `dragstart` is on `contentDOM`, and the payload does
         * not exist until it has run.
         */
        let inFlight: { from: number; to: number; dragId: string | undefined } | null = null;

        const onDragStart = (event: DragEvent): void => {
            const drag = draggedContainer(event);
            inFlight =
                drag?.origin === "block" && drag.block && drag.block.documentId === documentId
                    ? { from: drag.block.from, to: drag.block.to, dragId: drag.block.dragId }
                    : null;
        };
        /**
         * **`dragend` is not when the answer arrives.**
         *
         * A target embeds the container first and announces afterwards, because announcing first
         * deleted the block before the platform had said whether it could be embedded anywhere (see
         * `containerDrop`). The gesture is long over by then: the order, measured on 2026-08-28, is
         * `drop`, `dragend`, and only then the announcement — so disarming here is disarming a
         * heartbeat before the one event this exists to hear, and every move quietly became a copy.
         * Reported the same day, as "dragging an embed into a table copies again".
         *
         * So the arming outlives the drag, and what makes that safe is the `dragId`: a stale record
         * names a gesture that is over and can never be matched by another one. Only a drag with no id
         * — a payload from a bundle built before the id existed — still has to be given up here, since
         * for those the range is all there is and a table's cells all report the same document.
         */
        const onDragEnd = (): void => {
            if (!inFlight?.dragId) {
                inFlight = null;
            }
        };

        const onTaken = (event: Event): void => {
            const detail = (event as CustomEvent<BlockTaken>).detail;
            if (!inFlight || !detail || detail.documentId !== documentId || !(detail.into instanceof Node)) {
                return;
            }
            if (inFlight.dragId ? detail.dragId !== inFlight.dragId : detail.dragId !== undefined) {
                return;
            }
            if (detail.from !== inFlight.from || detail.to !== inFlight.to) {
                return;
            }
            if (!sharesAPage(view.dom, detail.into)) {
                return;
            }
            inFlight = null;
            const doc = view.state.doc;
            const from = doc.lineAt(Math.min(Math.max(detail.from, 0), doc.length)).from;
            const to = Math.min(doc.length, doc.lineAt(Math.min(Math.max(detail.to, 0), doc.length)).to + 1);
            if (to > from) {
                view.dispatch({ changes: { from, to, insert: "" } });
            }
        };

        view.dom.addEventListener("dragstart", onDragStart);
        view.dom.addEventListener("dragend", onDragEnd);
        document.addEventListener(BLOCK_TAKEN, onTaken);
        return {
            destroy: () => {
                view.dom.removeEventListener("dragstart", onDragStart);
                view.dom.removeEventListener("dragend", onDragEnd);
                document.removeEventListener(BLOCK_TAKEN, onTaken);
            }
        };
    });
}

/**
 * The three calls a **host that draws a box bigger than the editor in it** needs, so that the space
 * around the text says where a block would land (ADR 0012).
 *
 * This is `offerTextDrag`/`takeTextDrag`/`endTextDrag` from ADR 0012, for a container instead of a
 * word, and it exists for the same reason: a row is as tall as its tallest cell, so a cell with one
 * word in it can be thirty pixels of editor in two hundred and fifty pixels of `<td>`. The cell has
 * always *taken* a container dropped in that space — it just appended it to the end of the cell and
 * said nothing on the way, so the pointer went from "here, between these two blocks" over the text to
 * no answer at all two pixels lower, and the drop then landed somewhere else again. Reported on
 * 2026-08-27 as a cell that stops detecting a valid insertion position once the pointer moves in it.
 *
 * No synthetic event is needed, unlike the text version: `insertionLineAt` reads the pointer directly,
 * and the imprecise `posAtCoords` it uses answers "the end of the document" for a point below the last
 * line — which is what the space under a cell's text means.
 */
export function offerBlockDrop(view: EditorView, event: DragEvent): void {
    showBlockDropLine(view, event.shiftKey ? null : insertionLineAt(view, event));
}

/** The line the offer promised, taken away as it is read: the drop lands where the rule was drawn. */
export function takeBlockDrop(view: EditorView): number | null {
    const line = blockDropLineOf(view);
    showBlockDropLine(view, null);
    return line;
}

/** Takes away the drop rule {@link offerBlockDrop} drew, for a host whose drag left or ended without a drop. */
export function endBlockDrop(view: EditorView): void {
    showBlockDropLine(view, null);
}

/**
 * Writes an embed at a line a host worked out, rather than at the end of the editor.
 *
 * `appendEmbedToEditor` stays for the callers that genuinely mean the end — a paste with no pointer,
 * a capability call — and this is for the ones that have somewhere better.
 */
export async function placeEmbedInEditor(
    ctx: ContainerContext,
    view: EditorView,
    containerId: string,
    requested: EmbedMode,
    line: number | null,
    options: ContainerCommandOptions = {}
): Promise<void> {
    const at = line == null ? view.state.doc.length : insertionPosFor(view.state, line);
    await placeEmbed(ctx, options.containerId ?? ctx.containerId, view, at, containerId, requested, line);
    view.focus();
}

export interface ContainerDropOptions extends ContainerCommandOptions {
    /**
     * Refuses a drag this editor should handle itself. The document editor passes one: a block
     * dragged out of *this* page and dropped back into it is a move within one document, which
     * `blockDrag` handles as a text edit, and embedding a page's own section into itself is the one
     * thing that must not become.
     */
    reject?(drag: ContainerDrag): boolean;
}

/**
 * Dropping a container into the text.
 *
 * The insertion point is the drop point, not the cursor: dragging something to a particular line and
 * having it land where the caret happened to be is the kind of small wrongness that makes an editor
 * feel untrustworthy.
 *
 * **Hold shift to drop a reference instead of an embed.** The two are the same gesture aimed at the
 * same place and differ only in how much of the container comes with it — the whole thing rendered
 * where it stands, or a badge naming it — so making the second one a second gesture (drop, undo, open
 * the slash menu, find the container again) would be asking for the same drag twice. Shift is the
 * modifier the rest of the product uses for "the smaller version of what you just asked for", and the
 * `dragover` below says which one is on offer before the mouse comes up, because a modifier whose
 * effect you can only discover by letting go is a modifier nobody presses.
 */
/**
 * **A file dragged in from outside the product**, which is the same gesture as pasting one.
 *
 * What a dropped file becomes is what a pasted one becomes and what one dropped on the sidebar
 * becomes: a file container under the container whose text this is, embedded where it landed (§2.5).
 * Before this, an OS drop on a document did nothing at all — the handlers below took a
 * {@link CONTAINER_DRAG_TYPE} and nothing else, so the only way to get a picture into a page was to
 * copy it first, and the only way to get a PDF in was to make the container in the tree and drag it
 * back. Reported 2026-09-21: *"dragging a document there should work too"*.
 *
 * `types` rather than `files`, because a `dragover` may not read the store: the browser answers "are
 * there files" while a drag is in flight and hands over the files themselves only on the drop. A
 * container drag is checked first and carries no files, so the two can never be confused.
 *
 * **And it has to have come from outside**, which is the half that is not obvious. A picture already
 * on the page is an `<img>`, and dragging an image is a gesture the browser knows: Chromium puts the
 * image in the drag as a **file**, with a uuid for a name. So a picture dragged from one part of a
 * page to another arrived here indistinguishable from a screenshot dropped in from the desktop, and
 * was uploaded again — a second file container, a second embed, the same bytes. Reported 2026-09-21,
 * one image dragged between two sections leaving two pictures and three rows in the tree.
 */
/**
 * Files dropped **near** an editor rather than on it — a chat room's transcript, the strip under a
 * composer — put at the end of its text, through the same path as a drop on the text itself
 * ({@link takeFiles}): a file container under `into`, embedded, drawn at once while it uploads.
 */
export function takeFilesAtEnd(ctx: ContainerContext, into: string, view: EditorView, files: File[]): void {
    if (files.length > 0) {
        takeFiles(ctx, into, view, view.state.doc.length, files);
    }
}

/**
 * Whether a drag is bringing files in from outside — the desktop, another application, another tab —
 * and not a container, nor a picture lifted out of this window. For a drop target beside an editor
 * that wants to offer what the editor would take.
 */
export function isFileDrag(event: DragEvent): boolean {
    watchLocalDrags();
    return carriesFiles(event);
}

function carriesFiles(event: DragEvent): boolean {
    const types = event.dataTransfer?.types;
    return (
        types !== undefined && types.includes("Files") && !types.includes(CONTAINER_DRAG_TYPE) && !liftedInThisWindow()
    );
}

/**
 * Whether the drag in the air was **started in this window**, and therefore is not an incoming file.
 *
 * `dragstart` fires only for a drag that begins in this document — a drag from the desktop, from
 * another application or from another tab never raises one — so the presence of one is exactly the
 * question, and it needs no agreement between the editors about who started it. Read from `document`
 * rather than from a view, because the drag may begin several shadow roots down in a plugin's own
 * DOM (a picture is drawn by the file plugin) and will not pass through this editor's element at all.
 *
 * Cleared on **both** `dragend` and `drop`: `dragend` is the reliable one, and it does not arrive when
 * the element the drag started from is taken away mid-gesture — a stuck flag would mean the next real
 * file dropped on a page was silently ignored. Both clears run after this is read: the editors answer
 * `dragover` and `drop` on elements below `document` in the bubble phase.
 */
let liftedHere = false;
let watchingDrags = false;

function watchLocalDrags(): void {
    if (watchingDrags || typeof document === "undefined") {
        return;
    }
    watchingDrags = true;
    document.addEventListener("dragstart", () => (liftedHere = true), true);
    document.addEventListener("dragend", () => (liftedHere = false));
    document.addEventListener("drop", () => (liftedHere = false));
}

function liftedInThisWindow(): boolean {
    return liftedHere;
}

/** Whether this editor would accept anything at all — a read-only pane offers nothing. */
function writable(ctx: ContainerContext, view?: EditorView): boolean {
    return ctx.permission.value !== "view" && view?.state.readOnly !== true;
}

/**
 * Drag-and-drop into the text: a container (shift for a reference) or files from outside, at the drop
 * point, created under `options.containerId` or the context's container. The two orphaned comments
 * above {@link takeFilesAtEnd} ("Dropping a container into the text." and the one on files from
 * outside) describe this extension.
 */
export function containerDrop(ctx: ContainerContext, options: ContainerDropOptions = {}): Extension {
    const into = options.containerId ?? ctx.containerId;
    watchLocalDrags();

    /**
     * Whether this drag is one we would take, and therefore one the pointer should offer.
     *
     * It also draws the promise. An **embed** is a block, so the promise is a rule between two blocks
     * (ADR 0012); a **reference** is a word, so the promise stays CodeMirror's caret and this takes the
     * rule away — which is what makes shift visibly change the answer while the pointer is still
     * moving, exactly as it already changes the badge.
     */
    const offered = (event: DragEvent, view?: EditorView): boolean => {
        if (carriesFiles(event)) {
            if (!writable(ctx, view)) {
                return false;
            }
            event.preventDefault();
            event.dataTransfer!.dropEffect = "copy";
            if (view) {
                showBlockDropLine(view, insertionLineAt(view, event));
            }
            return true;
        }
        if (!event.dataTransfer?.types.includes(CONTAINER_DRAG_TYPE)) {
            return false;
        }
        event.preventDefault();
        // `link`, so the cursor itself changes the moment shift goes down: the browser draws a
        // different badge for each effect, and both are in the sidebar's `effectAllowed`.
        event.dataTransfer.dropEffect = event.shiftKey ? "link" : "copy";
        if (view) {
            showBlockDropLine(view, event.shiftKey ? null : insertionLineAt(view, event));
        }
        return true;
    };

    /** Puts the dropped container where the pointer was. Answers whether the drop was taken. */
    const accept = (event: DragEvent, view: EditorView): boolean => {
        // Read here, at the top of the handler, and used after the await below: `dataTransfer` is
        // unreadable the moment this returns.
        const files = carriesFiles(event) ? [...(event.dataTransfer?.files ?? [])] : [];
        if (files.length > 0) {
            if (!writable(ctx, view)) {
                return false;
            }
            event.preventDefault();
            const line = blockDropLineOf(view) ?? insertionLineAt(view, event);
            showBlockDropLine(view, null);
            takeFiles(ctx, into, view, line == null ? view.state.doc.length : insertionPosFor(view.state, line), files);
            return true;
        }
        const drag = draggedContainer(event);
        const containerId = drag?.containerId;
        if (!drag || !containerId || options.reject?.(drag)) {
            return false;
        }
        event.preventDefault();

        // Read now, used after the await below: the pointer is gone by the time the platform has
        // answered, and `posAtCoords` on a stale coordinate would land the drop somewhere else.
        // `dropPointAt` rather than the precise `posAtCoords`, which answers `null` for a point on a
        // line with no text under it and sent a shift-held reference to wherever the *cursor* was.
        const at = dropPointAt(view, event);
        const requested: EmbedMode = event.shiftKey ? "link" : "embed";
        // The line the rule was drawn on, read before it is taken away: the drop lands where the drag
        // said it would, and not one line off because the pointer moved between the last `dragover`
        // and the release.
        const insertLine = event.shiftKey ? null : (blockDropLineOf(view) ?? insertionLineAt(view, event));
        showBlockDropLine(view, null);

        // **Inserted first, and only then announced.** The source is told to let go of the block by
        // an event on `document` (ADR 0012), and it obeys synchronously — while this insert is still
        // waiting on the platform to say whether the container may be embedded here. Announcing first
        // meant the source deleted its line, the page it was on re-rendered, and a table on that page
        // rebuilt its cells: the very view this was about to write into was destroyed, so the
        // dispatch went nowhere. The card left the page and never arrived in the cell.
        //
        // Measured on 2026-08-27 as `e2e/documents.spec.ts` → "drops a card from the page into a cell
        // of the table below it": the cell stayed empty and the page lost the card. Nothing announces
        // until the block is somewhere.
        void placeEmbed(ctx, into, view, at, containerId, requested, insertLine).then(() => {
            announceBlockTaken(drag, view.contentDOM);
        });
        return true;
    };

    return [
        blockDropLine(),
        // The rule this draws lands on a *line*, and a card has none: `block-rule.ts` is the same
        // promise, put on the card itself.
        blockRuleOnCards(),
        blockMoveSource(into),
        EditorView.domEventHandlers({
            dragover: (event, view) => offered(event, view),
            drop: (event, view) => accept(event, view),
            // Only when the pointer has really gone: `dragleave` fires for every hop between the lines
            // inside the content as well, and clearing on those would blink the rule off and on all
            // the way down the page.
            dragleave: (event, view) => {
                const going = event.relatedTarget;
                if (!(going instanceof Node) || !view.dom.contains(going)) {
                    showBlockDropLine(view, null);
                }
                return false;
            },
            // The source says the gesture is over. A drag that ends anywhere — cancelled with Escape,
            // dropped on something else, let go outside the window — leaves no rule behind.
            dragend: (_event, view) => {
                showBlockDropLine(view, null);
                return false;
            }
        }),
        marginDrop(offered, accept),
        filePaste(ctx, into)
    ];
}

/**
 * Pasting a picture — a screenshot, an image copied out of a browser — or any other file.
 *
 * It did nothing at all, everywhere. `clipboard.ts` reads the three text flavours and nothing else, so
 * a clipboard holding only `image/png` came back as "not ours", CodeMirror's own paste found no text
 * either, and the keystroke vanished. Reported 2026-09-13 for chat and documents, and true of every
 * editor this extension is in: a page, a chat message, a mail reply, a table cell.
 *
 * What a pasted file becomes is what a dropped one becomes in the sidebar: a **file container**, made
 * by whichever plugin provides `file.create` (§2.5), under the container whose text this is — a draft
 * for a message, so the picture goes out with it (`outbound.ts`), the page for a page — and embedded
 * where the caret was. One path for bytes in the product, not a second one in the editor.
 *
 * **Text wins when there is text.** Excel, Word and LibreOffice put a *picture* of the copied cells on
 * the clipboard beside the cells themselves, and pasting a table as a screenshot of a table would be a
 * worse bug than the one this fixes. So files are taken only from a clipboard with no `text/plain` —
 * which is exactly a screenshot, and exactly "Copy image" in a browser (that one carries an `<img>` as
 * `text/html`, and `Prec.highest` is what keeps `clipboard.ts` from turning it into a link to a site
 * this page may not load from).
 *
 * The upload takes seconds and the person goes on typing, so the paste point is held in a state field
 * and mapped through every edit meanwhile, rather than read off a document that has since moved.
 *
 * A file **dropped** in from outside the product takes the same path from {@link takeFiles} on; only
 * the landing point differs, because a drop has a pointer and a paste has a caret. See
 * {@link carriesFiles}.
 */
function filePaste(ctx: ContainerContext, into: string): Extension {
    return [
        pendingPastes,
        Prec.highest(
            EditorView.domEventHandlers({
                paste(event, view) {
                    const files = pastedFiles(event.clipboardData);
                    if (files.length === 0 || !writable(ctx, view)) {
                        return false;
                    }
                    event.preventDefault();
                    takeFiles(ctx, into, view, view.state.selection.main.head, files);
                    return true;
                }
            })
        )
    ];
}

/** Pastes and drops are numbered together: each is one set of files landing at one point. */
let nextUpload = 0;

/**
 * Holds the point the files will land at and starts the upload.
 *
 * The point is held in a state field rather than read again later because the upload takes seconds
 * and the person goes on typing meanwhile — see {@link pendingPastes}.
 */
function takeFiles(ctx: ContainerContext, into: string, view: EditorView, pos: number, files: File[]): void {
    const id = ++nextUpload;
    const picture = files.find((file) => file.type.startsWith("image/") || file.type.startsWith("video/"));
    uploading.set(id, {
        label: files.length === 1 ? files[0]!.name || "file" : `${files.length} files`,
        preview: picture ? URL.createObjectURL(picture) : undefined,
        video: picture?.type.startsWith("video/") === true
    });
    view.dispatch({ effects: holdPaste.of({ id, pos }) });
    void uploadFiles(ctx, into, view, id, files);
}

/**
 * What each held paste is, for the stand-in drawn where it will land. Outside the state because it
 * never changes and holds an object URL that has to be revoked exactly once, when the paste is done.
 */
const uploading = new Map<number, { label: string; preview: string | undefined; video: boolean }>();

/**
 * **The paste, shown where it is going, at the size it is going to be.**
 *
 * Nothing used to appear until the file container had been made, the bytes hashed, a ticket asked
 * for, the bytes sent and checked, the row updated and the embed checked for a ring — four or five
 * round trips, seconds on a phone, with the screenshot simply not there and no sign that it would be.
 * The picture is on this machine already, so it is drawn from it at once, and the real embed takes its
 * place when the file is stored.
 *
 * **Drawn as the embed will be drawn** (ADR 0227): on a line of its own, where `placeEmbed` will put
 * the card, at the picture's own width capped at the column's, with the embed's padding round it. It
 * used to be a faded thumbnail capped at 24rem by 16rem inside the line, so a pasted picture appeared
 * at one size, became a card a line tall, then a box of no size at all, and only then the picture at
 * its real size — reported 2026-10-09 as two seconds of flicker between two sizes. Now the only thing
 * that changes when the embed lands is the caption going away, and it is laid over the picture rather
 * than under it, so it takes no room of its own. Anything that is not a picture gets its name.
 *
 * A video is drawn the same way, by a muted `<video>` that never plays — which shows its first frame,
 * and is the same picture of "this is where it goes" for a clip that takes ten times as long to send.
 */
class UploadingWidget extends WidgetType {
    constructor(readonly id: number) {
        super();
    }

    eq(other: UploadingWidget): boolean {
        return other.id === this.id;
    }

    toDOM(): HTMLElement {
        const what = uploading.get(this.id);
        const box = document.createElement("div");
        box.className = "cm-note-uploading";
        box.dataset.noteUpload = String(this.id);
        box.setAttribute("aria-live", "polite");
        if (what?.preview) {
            const picture = document.createElement(what.video ? "video" : "img");
            if (picture instanceof HTMLVideoElement) {
                picture.muted = true;
                picture.playsInline = true;
                picture.preload = "metadata";
            } else {
                picture.alt = "";
            }
            picture.src = what.preview;
            picture.className = "cm-note-uploading-picture";
            box.append(picture);
        }
        const caption = document.createElement("span");
        caption.className = "cm-note-uploading-label";
        caption.textContent = what?.preview ? "Uploading…" : `Uploading ${what?.label ?? "file"}…`;
        box.append(caption);
        return box;
    }

    ignoreEvent(): boolean {
        return true;
    }
}

/** Files on a clipboard that carries no text. See {@link filePaste} for why text disqualifies it. */
function pastedFiles(data: DataTransfer | null): File[] {
    if (!data || data.files.length === 0 || data.getData("text/plain").trim() !== "") {
        return [];
    }
    return [...data.files];
}

const holdPaste = StateEffect.define<{ id: number; pos: number }>();
const releasePaste = StateEffect.define<number>();

/** Where each paste still uploading will land, kept current through the edits made meanwhile. */
const pendingPastes: StateField<ReadonlyMap<number, number>> = StateField.define<ReadonlyMap<number, number>>({
    create: () => new Map(),
    update(held, tr) {
        let next =
            tr.docChanged && held.size > 0
                ? new Map([...held].map(([id, pos]) => [id, tr.changes.mapPos(pos)]))
                : undefined;
        for (const effect of tr.effects) {
            if (effect.is(holdPaste)) {
                next ??= new Map(held);
                next.set(effect.value.id, effect.value.pos);
            } else if (effect.is(releasePaste)) {
                next ??= new Map(held);
                next.delete(effect.value);
            }
        }
        return next ?? held;
    },
    // A block widget, so it is computed from the state and not only the field: it stands **before
    // the line the embed will be written on** (`pasteLine`), or after the last line when that is past
    // the end — exactly where `placeEmbed` puts the card that replaces it.
    provide: (field) => [
        // The empty page's hint is not drawn under a paste that is about to fill it.
        placeholderHeld.from(field, (held) => held.size > 0),
        EditorView.decorations.compute([field], (state) => {
            const held = state.field(field);
            if (held.size === 0) {
                return Decoration.none;
            }
            return Decoration.set(
                [...held].map(([id, pos]) => {
                    const number = pasteLine(state, pos);
                    const widget = new UploadingWidget(id);
                    return number <= state.doc.lines
                        ? Decoration.widget({ widget, block: true, side: -1 }).range(state.doc.line(number).from)
                        : Decoration.widget({ widget, block: true, side: 1 }).range(state.doc.length);
                }),
                true
            );
        })
    ]
});

/**
 * The block line a picture pasted at `pos` goes on: this one when it is empty or the caret is at its
 * start, otherwise the one after — a screenshot pasted at the end of a sentence belongs under it, not
 * on top of it.
 */
function pasteLine(state: EditorState, pos: number): number {
    const line = state.doc.lineAt(pos);
    return line.text.trim() === "" || pos === line.from ? line.number : line.number + 1;
}

/** `image.png` is what every screenshot is called; a tree full of those is a tree nobody can read. */
function pastedName(file: File, index: number): string {
    if (!/^image\.\w+$/i.test(file.name) && file.name) {
        return file.name;
    }
    const extension = /\.(\w+)$/.exec(file.name)?.[1] ?? file.type.split("/")[1] ?? "png";
    const now = new Date();
    const pad = (value: number): string => String(value).padStart(2, "0");
    const stamp =
        `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
        `${pad(now.getHours())}.${pad(now.getMinutes())}.${pad(now.getSeconds())}`;
    return `Pasted image ${stamp}${index > 0 ? ` (${index + 1})` : ""}.${extension}`;
}

/**
 * **The stand-in's picture, laid over the card that replaces it until the card has drawn its own.**
 *
 * The card is held at the stand-in's size (`primeEmbed`) and the file's view is answered from this
 * tab (`recentUploads` in the shell), so nothing moves when the embed is written — but the card is
 * still empty for the frames its container takes to mount and its picture takes to decode, which on a
 * phone is long enough to see as a blink. A copy of the stand-in's picture is placed exactly where it
 * was, in the scroller so it moves with the page, and taken away once the card holds a picture that
 * has pixels — or after a second and a half, whatever the card is doing, so it can never outstay the
 * thing it is covering for.
 *
 * Answers a promise that settles when the copy is gone, so the object URL it shows can be revoked
 * then and not before.
 */
function veil(view: EditorView, picture: HTMLElement, containerId: string): Promise<void> {
    const scroller = view.scrollDOM;
    const at = picture.getBoundingClientRect();
    const frame = scroller.getBoundingClientRect();
    const copy = picture.cloneNode(true) as HTMLElement;
    copy.setAttribute("aria-hidden", "true");
    copy.style.cssText =
        `position:absolute;z-index:1;pointer-events:none;margin:0;` +
        `left:${at.left - frame.left + scroller.scrollLeft - scroller.clientLeft}px;` +
        `top:${at.top - frame.top + scroller.scrollTop - scroller.clientTop}px;` +
        `width:${at.width}px;height:${at.height}px`;
    scroller.append(copy);
    const started = performance.now();
    return new Promise((resolve) => {
        const check = (): void => {
            if (!copy.isConnected || drawnInCard(view, containerId) || performance.now() - started > 1500) {
                copy.remove();
                resolve();
                return;
            }
            requestAnimationFrame(check);
        };
        requestAnimationFrame(check);
    });
}

/** Whether the card for `containerId` shows a picture with pixels in it, looked for through its shadow roots. */
function drawnInCard(view: EditorView, containerId: string): boolean {
    const card = view.contentDOM.querySelector(`[data-note-embed="${CSS.escape(containerId)}"]`);
    const find = (root: ParentNode): boolean => {
        for (const element of root.querySelectorAll("*")) {
            if (element instanceof HTMLImageElement && element.complete && element.naturalWidth > 0) {
                return true;
            }
            if (element instanceof HTMLVideoElement && element.readyState >= 2) {
                return true;
            }
            if (element.shadowRoot && find(element.shadowRoot)) {
                return true;
            }
        }
        return false;
    };
    return card !== null && find(card.shadowRoot ?? card);
}

async function uploadFiles(
    ctx: ContainerContext,
    into: string,
    view: EditorView,
    id: number,
    files: File[]
): Promise<void> {
    const veils: Promise<void>[] = [];
    try {
        const capability = await ctx.capabilities.get("file.create");
        if (!capability) {
            ctx.ui.toast("Files cannot be pasted here", {
                kind: "error",
                description: "No installed plugin provides a file container type."
            });
            return;
        }
        for (const [index, file] of files.entries()) {
            const name = pastedName(file, index);
            let created: string | undefined;
            try {
                const result = (await capability.invoke({
                    containerId: into,
                    parentId: into,
                    name,
                    type: file.type,
                    bytes: file
                })) as { containerId?: string } | undefined;
                created = result?.containerId;
            } catch (error) {
                ctx.log.warn(`could not paste ${name}`, { error: String(error) });
                ctx.ui.toast(`Could not paste ${name}`, { kind: "error", description: String(error) });
            }
            // The editor may have closed while the bytes were on their way: the file is stored and in
            // the tree, and there is simply no longer a text for it to appear in.
            const pos = view.dom.isConnected ? view.state.field(pendingPastes, false)?.get(id) : undefined;
            if (!created || pos === undefined) {
                continue;
            }
            // The card that replaces the stand-in starts out the size the stand-in is: its height held
            // open while the file's own view mounts, and the shape a picture takes said before the
            // shell has looked it up — so the swap is the caption going away and nothing else.
            const shown = view.dom.querySelector<HTMLElement>(`[data-note-upload="${id}"] .cm-note-uploading-picture`);
            const standIn = shown?.parentElement;
            if (standIn && shown && index === 0 && /^(image|video)\//.test(file.type)) {
                primeEmbed(created, {
                    block: standIn.getBoundingClientRect().height,
                    card: shown.getBoundingClientRect().height,
                    shape: { chrome: "none", size: "natural", keepsAspect: true }
                });
            }
            // The stand-in goes **before** the embed is written, in the same task, so nothing is painted
            // between the two. Left in place, it sat on the line the embed was written onto and was then
            // moved under it: CodeMirror reused the card's element across those updates while
            // destroying the widget that had mounted the container into it, and the picture's card
            // was left mounted to nothing — an empty box until the page was reopened.
            const line = pasteLine(view.state, pos);
            // And the picture stays on screen over the place it was, until the card under it has
            // drawn its own — the file's view mounts, reads the row, decodes the bytes, a few frames
            // that were a blank and then a grey box at the right size. See `veil`.
            if (shown && index === 0) {
                veils.push(veil(view, shown, created));
            }
            view.dispatch({ effects: releasePaste.of(id) });
            // `fresh`: a file made a moment ago under this very container embeds nothing and cannot
            // close a ring, so the round trip that would ask is skipped.
            await placeEmbed(ctx, into, view, pos, created, "embed", line, { fresh: true });
            // The next file goes under this one, which is where the embed just left the caret.
            if (index < files.length - 1) {
                view.dispatch({ effects: holdPaste.of({ id, pos: view.state.selection.main.head }) });
            }
        }
    } finally {
        const preview = uploading.get(id)?.preview;
        uploading.delete(id);
        if (preview) {
            // Once nothing shows it any more: the veil over the new card is a copy of the stand-in.
            void Promise.all(veils).then(() => URL.revokeObjectURL(preview));
        }
        if (view.dom.isConnected) {
            view.dispatch({ effects: releasePaste.of(id) });
        }
    }
}

/**
 * The same drop, aimed at the parts of the page **CodeMirror will not tell this editor about**: the
 * margins either side of the text, and the space around a card.
 *
 * ## The margins
 *
 * CodeMirror registers `domEventHandlers` on `contentDOM`, and this editor gives that element a
 * measure (`max-width: min(--note-measure, 100% - 3rem)`, `style.css`) so prose stays readable. In a
 * wide pane that leaves a strip of scroller down each side which is visibly *the page* and was not a
 * drop target at all: a container dragged there got the "no" cursor, and letting go did nothing —
 * the pane underneath had already decided the middle was the document's (`EditorPane.zoneFor`), so
 * nothing else took it either.
 *
 * ## Around a card
 *
 * `EmbedWidget.ignoreEvent()` is true, because clicks, keys and drags inside an embedded container
 * belong to that container. CodeMirror takes that literally and at the door: `eventBelongsToEditor`
 * walks up from the target and drops the event if any widget on the way ignores events — so **every**
 * drag over a card, including the parts of it that are this page's own chrome and the empty room
 * around a table narrower than the page, was invisible to the handlers above.
 *
 * That is the second half of a report from 2026-08-28: "I have an embed directly above a table, it
 * seems like I am not able to drag another embed between the table and the embed". Between them there
 * is nothing but card, so nothing offered anything, and the drop fell through to the shell — which
 * opened what was dropped in a new tab. Measured the same day: no rule drawn anywhere along the
 * crawl from one card into the next, and a second tab afterwards.
 *
 * The container inside still gets first refusal, because this runs in the **bubble** phase and stands
 * back from anything already taken — a table cell's `<td>` handlers, an editor mounted in an embedded
 * page. `defaultPrevented` is the same arbitration the rest of the product uses.
 *
 * ## And out of the way of a block drag
 *
 * `block-drag.ts` listens on this element with `capture` and stops propagation while one of this
 * page's own blocks is in the air, so a section dragged across the margin reorders rather than
 * embedding itself. Over a card it deliberately lets the event through — the card may want it — and
 * takes what nobody claimed on the way back up, one listener along from this one. So this asks first,
 * and stands back for the whole gesture: a block of this page moving within this page is that file's,
 * and turning it into an embed of the section would be a different thing entirely.
 */
function marginDrop(
    offered: (event: DragEvent, view?: EditorView) => boolean,
    accept: (event: DragEvent, view: EditorView) => boolean
): Extension {
    return ViewPlugin.define((view) => {
        /** Whether the editor's own handlers will never see this — which is the whole of what this is for. */
        const unheard = (event: DragEvent): boolean => {
            const target = event.target;
            if (!(target instanceof Node) || !view.contentDOM.contains(target)) {
                return true;
            }
            // A card and everything drawn in it: the wrapper this editor draws, the host the container
            // is mounted in, and — since a shadow root retargets to its host — everything inside it.
            return target instanceof Element && target.closest(".cm-note-embed, .cm-note-embed-block") !== null;
        };
        const mine = (event: DragEvent): boolean =>
            !event.defaultPrevented && !draggingABlock(view.state) && unheard(event);
        const onDragOver = (event: DragEvent): void => {
            if (mine(event)) {
                // The view too, so the margin draws the same rule the text does — `insertionLineAt`
                // resolves an x outside the text to the nearest position on the line at that y, which
                // is exactly what the strip and the space around a card mean.
                offered(event, view);
            }
        };
        const onDrop = (event: DragEvent): void => {
            if (mine(event)) {
                accept(event, view);
            }
        };

        const dom = view.scrollDOM;
        dom.addEventListener("dragover", onDragOver);
        dom.addEventListener("drop", onDrop);
        return {
            destroy() {
                dom.removeEventListener("dragover", onDragOver);
                dom.removeEventListener("drop", onDrop);
            }
        };
    });
}

/**
 * A container dragged from anywhere in the product, read off a plain DOM drop — no editor involved.
 *
 * The same payload {@link containerDrop} reads, decoded for the surfaces where the editor is not the
 * thing under the pointer. A chat transcript is most of what is on screen in a chat, and a message
 * being written is a box at the bottom of it: dropping a diagram "on the chat" is the obvious gesture
 * and used to do nothing at all, because the only target that accepted one was that box — and only
 * once somebody had clicked into it, since before that there is no editor to drop onto.
 *
 * Shift means the same thing here as everywhere: the smaller version, a reference rather than an
 * embed.
 */
export function containerFromDrag(event: DragEvent): { containerId: string; mode: EmbedMode } | undefined {
    const drag = draggedContainer(event);
    if (!drag?.containerId) {
        return undefined;
    }
    return { containerId: drag.containerId, mode: event.shiftKey ? "link" : "embed" };
}

/** Whether a drag carries a container, for a `dragover` that has to decide whether to accept it. */
export function isContainerDrag(event: DragEvent): boolean {
    return event.dataTransfer?.types.includes(CONTAINER_DRAG_TYPE) === true;
}

export interface AppendEmbedOptions {
    /**
     * The caller knows this embed cannot close a ring, so the platform is not asked.
     *
     * The question is a round trip, and the gesture waits on it before anything appears. For a chat
     * message quoted into the draft below it that wait bought nothing — a ring would need the quoted
     * message to reach a draft nobody has embedded anywhere — and through the apps' local copy it was
     * up to ten seconds on a slow network, after which the copy's 503 read as a refusal and the quote
     * arrived as a reference "because it would put the page inside itself". The mount-time guard in
     * the shell still stands behind this.
     */
    cannotCloseRing?: boolean;
}

/**
 * Puts an embed at the end of a document nobody has an editor open on.
 *
 * The counterpart of {@link containerDrop} for a drop that landed outside the text: there is no
 * insertion point to speak of, so the end of the message is the honest one — it is where the next
 * thing typed would go. The same recursion check runs, and the same quiet downgrade to a reference.
 */
export async function appendEmbed(
    ctx: ContainerContext,
    handle: DocumentHandle,
    into: string,
    containerId: string,
    requested: EmbedMode,
    options: AppendEmbedOptions = {}
): Promise<void> {
    const mode = options.cannotCloseRing ? requested : await resolveMode(ctx, into, containerId, requested);
    const content = handle.doc.getText(CONTENT);
    const current = content.toString();
    // An embed is a block and needs a line of its own; a reference is a word and can follow a
    // sentence with a space. Neither should open with a blank line in an empty message.
    const prefix = current.length === 0 ? "" : current.endsWith("\n") ? "" : mode === "embed" ? "\n" : " ";
    content.insert(current.length, `${prefix}${encodeEmbed({ containerId, mode })}\n`);
    handle.doc.commit();
}
