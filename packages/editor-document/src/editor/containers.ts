import { decodeEmbed, encodeEmbed, type EmbedMode } from "@note/editor-model";
import type { ContainerContext, DocumentHandle } from "@note/plugin-api";
import { CONTAINER_DRAG_TYPE, decodeContainerDrag, type ContainerDrag } from "@note/protocol";
import type { Extension } from "@codemirror/state";
import { EditorView, ViewPlugin } from "@codemirror/view";
import { blockDropLine, blockDropLineOf, insertionLineAt, insertionPosFor, showBlockDropLine } from "./block-drop.js";
import type { SlashCommand, SlashResult } from "./slash.js";
import { CONTENT } from "./collab.js";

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
            view.dispatch({ changes: { from, to, insert: "" }, selection: { anchor: from } });
            const container = await ctx.containers.create({
                type: "table",
                parentId: options.containerId ?? ctx.containerId,
                title: "Table"
            });
            const text = `${encodeEmbed({ containerId: container.id, mode: "embed" })}\n`;
            view.dispatch({
                changes: { from, insert: text },
                selection: { anchor: from + text.length },
                scrollIntoView: true
            });
            view.focus();
        }
    };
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
            search: (query) => findContainers(ctx, into, query, "embed")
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
            search: (query) => findContainers(ctx, into, query, "link")
        }
    ];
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
    // An embed is a block and goes on a line of its own; a reference is a word and stays in the
    // sentence it was typed into.
    const encoded = encodeEmbed({ containerId, mode });
    const text = mode === "embed" ? `${encoded}\n` : `${encoded} `;
    view.dispatch({
        changes: { from, to, insert: text },
        selection: { anchor: from + text.length },
        scrollIntoView: true
    });
    view.focus();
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
    insertLine?: number | null
): Promise<void> {
    const mode = await resolveMode(ctx, into, containerId, requested);
    // A block lands **between** blocks, which is what the rule drawn during the drag promised: at the
    // start of the line it was drawn above, or at the end of the document when it was drawn under the
    // last one. It used to land at the exact character under the pointer and open a `\n` in front of
    // itself, so a drop aimed at the middle of a sentence cut the sentence in half — and the caret on
    // offer at the time said so, which is why both were wrong together (ADR 0081).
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
 * A block that has been taken by another editor, so the editor it came from can let it go (ADR 0082).
 *
 * The event travels on `document`, for the reason ADR 0079 gives about `note-text-taken`: the two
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
    into: Node;
}

/**
 * Whether one of these two editors is drawn inside the other — across shadow roots.
 *
 * `Node.contains` stops at a shadow boundary, and every embedded container is a shadow root, so the
 * plain test answers **no** for a table cell that is visibly in the middle of the page. This climbs
 * out of each root by its host until it runs out of roots.
 *
 * Either direction counts, and that is the whole definition of "the same page" here: dragging a card
 * from the page *into* a cell makes the receiver a descendant of the source, and dragging it back
 * *out* makes the source a descendant of the receiver. Two documents in two panes are neither, which
 * is why a block dropped there still embeds and leaves the original alone.
 */
function sharesAPage(a: Node, b: Node): boolean {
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
 * Says that this editor has taken a block, so the one holding it can delete it.
 *
 * Called by every target that accepts a container drag of a block — the editor's own drop, and the
 * table cell's, which draws a box bigger than the editor in it and answers for the space around it.
 */
export function announceBlockTakenFromEvent(event: DragEvent, into: Node): void {
    const data = event.dataTransfer?.getData(CONTAINER_DRAG_TYPE);
    const drag = data ? decodeContainerDrag(data) : undefined;
    if (drag) {
        announceBlockTaken(drag, into);
    }
}

export function announceBlockTaken(drag: ContainerDrag, into: Node): void {
    if (drag.origin !== "block" || !drag.block) {
        return;
    }
    document.dispatchEvent(
        new CustomEvent<BlockTaken>(BLOCK_TAKEN, {
            detail: { documentId: drag.block.documentId, from: drag.block.from, to: drag.block.to, into }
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
        let inFlight: { from: number; to: number } | null = null;

        const onDragStart = (event: DragEvent): void => {
            const data = event.dataTransfer?.getData(CONTAINER_DRAG_TYPE);
            const drag = data ? decodeContainerDrag(data) : undefined;
            inFlight =
                drag?.origin === "block" && drag.block && drag.block.documentId === documentId
                    ? { from: drag.block.from, to: drag.block.to }
                    : null;
        };
        const onDragEnd = (): void => {
            inFlight = null;
        };

        const onTaken = (event: Event): void => {
            const detail = (event as CustomEvent<BlockTaken>).detail;
            if (!inFlight || !detail || detail.documentId !== documentId || !(detail.into instanceof Node)) {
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
 * around the text says where a block would land (ADR 0082).
 *
 * This is `offerTextDrag`/`takeTextDrag`/`endTextDrag` from ADR 0079, for a container instead of a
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
export function containerDrop(ctx: ContainerContext, options: ContainerDropOptions = {}): Extension {
    const into = options.containerId ?? ctx.containerId;

    /**
     * Whether this drag is one we would take, and therefore one the pointer should offer.
     *
     * It also draws the promise. An **embed** is a block, so the promise is a rule between two blocks
     * (ADR 0081); a **reference** is a word, so the promise stays CodeMirror's caret and this takes the
     * rule away — which is what makes shift visibly change the answer while the pointer is still
     * moving, exactly as it already changes the badge.
     */
    const offered = (event: DragEvent, view?: EditorView): boolean => {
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
        const data = event.dataTransfer?.getData(CONTAINER_DRAG_TYPE);
        const drag = data ? decodeContainerDrag(data) : undefined;
        const containerId = drag?.containerId;
        if (!drag || !containerId || options.reject?.(drag)) {
            return false;
        }
        event.preventDefault();

        // Read now, used after the await below: the pointer is gone by the time the platform has
        // answered, and `posAtCoords` on a stale coordinate would land the drop somewhere else.
        const at = view.posAtCoords({ x: event.clientX, y: event.clientY }) ?? view.state.selection.main.head;
        const requested: EmbedMode = event.shiftKey ? "link" : "embed";
        // The line the rule was drawn on, read before it is taken away: the drop lands where the drag
        // said it would, and not one line off because the pointer moved between the last `dragover`
        // and the release.
        const insertLine = event.shiftKey ? null : (blockDropLineOf(view) ?? insertionLineAt(view, event));
        showBlockDropLine(view, null);

        // **Inserted first, and only then announced.** The source is told to let go of the block by
        // an event on `document` (ADR 0082), and it obeys synchronously — while this insert is still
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
        marginDrop(offered, accept)
    ];
}

/**
 * The same drop, aimed at the **margins** — the empty column either side of the text.
 *
 * CodeMirror registers `domEventHandlers` on `contentDOM`, and this editor gives that element a
 * measure (`max-width: min(--note-measure, 100% - 3rem)`, `style.css`) so prose stays readable. In a
 * wide pane that leaves a strip of scroller down each side which is visibly *the page* and was not a
 * drop target at all: a container dragged there got the "no" cursor, and letting go did nothing —
 * the pane underneath had already decided the middle was the document's (`EditorPane.zoneFor`), so
 * nothing else took it either.
 *
 * Aiming is not a problem, because `posAtCoords` resolves an x outside the text to the nearest
 * position on the line at that y. The strip is simply where the line's own margin is.
 *
 * Registered on `scrollDOM` on the **bubble** phase, and only for events that did not come from
 * inside the content — those are the handler above's, already dealt with, and taking them here as
 * well would insert the embed twice. Bubbling is also what keeps this out of the way of an in-page
 * block drag: `block-drag.ts` listens on this element with `capture` and stops propagation while one
 * is in the air, so a section dragged across the margin still reorders rather than embedding itself.
 */
function marginDrop(
    offered: (event: DragEvent, view?: EditorView) => boolean,
    accept: (event: DragEvent, view: EditorView) => boolean
): Extension {
    return ViewPlugin.define((view) => {
        const outside = (event: DragEvent): boolean => {
            const target = event.target;
            return !(target instanceof Node) || !view.contentDOM.contains(target);
        };
        const onDragOver = (event: DragEvent): void => {
            if (outside(event)) {
                // The view too, so the margin draws the same rule the text does — `insertionLineAt`
                // resolves an x beside the text to the nearest position on the line at that y, which
                // is exactly what the strip means.
                offered(event, view);
            }
        };
        const onDrop = (event: DragEvent): void => {
            if (outside(event)) {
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
    const data = event.dataTransfer?.getData(CONTAINER_DRAG_TYPE);
    const drag = data ? decodeContainerDrag(data) : undefined;
    if (!drag?.containerId) {
        return undefined;
    }
    return { containerId: drag.containerId, mode: event.shiftKey ? "link" : "embed" };
}

/** Whether a drag carries a container, for a `dragover` that has to decide whether to accept it. */
export function isContainerDrag(event: DragEvent): boolean {
    return event.dataTransfer?.types.includes(CONTAINER_DRAG_TYPE) === true;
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
    requested: EmbedMode
): Promise<void> {
    const mode = await resolveMode(ctx, into, containerId, requested);
    const content = handle.doc.getText(CONTENT);
    const current = content.toString();
    // An embed is a block and needs a line of its own; a reference is a word and can follow a
    // sentence with a space. Neither should open with a blank line in an empty message.
    const prefix = current.length === 0 ? "" : current.endsWith("\n") ? "" : mode === "embed" ? "\n" : " ";
    content.insert(current.length, `${prefix}${encodeEmbed({ containerId, mode })}\n`);
    handle.doc.commit();
}
