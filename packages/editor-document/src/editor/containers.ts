import { encodeEmbed, type EmbedMode } from "@note/editor-model";
import type { ContainerContext } from "@note/plugin-api";
import { CONTAINER_DRAG_TYPE, type ContainerDrag } from "@note/protocol";
import { chooseFiles } from "@note/ui/lib/choose-files";
import { Prec, StateEffect, type Extension } from "@codemirror/state";
import { EditorView, ViewPlugin } from "@codemirror/view";
import { blockDropLine, blockDropLineOf, insertionLineAt, insertionPosFor, showBlockDropLine } from "./block-drop.js";
import { draggingABlock } from "./block-drag.js";
import { announceBlockTaken, blockMoveSource, draggedContainer } from "./block-move.js";
import { blockRuleOnCards } from "./block-rule.js";
import { dropPointAt } from "./drop-caret.js";
import { dropEffectFor, dropModeOf } from "./drop-mode.js";
import { cardAtCaret, placeEmbed, resolveMode } from "./embed-placement.js";
import { pendingPastes, takeFiles } from "./file-upload.js";
import type { SlashCommand, SlashResult } from "./slash.js";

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

/** What tells "Embed a container" from "Reference a container"; the label is the picker's title too. */
interface PickContainerSpec {
    id: string;
    label: string;
    keywords: string[];
    mode: EmbedMode;
}

/** A slash command that puts a container into the text as `spec.mode`, picked or searched for. */
function pickContainerCommand(ctx: ContainerContext, into: string, spec: PickContainerSpec): SlashCommand {
    const { mode } = spec;
    return {
        id: spec.id,
        label: spec.label,
        detail: "type to search",
        keywords: spec.keywords,
        /**
         * Bare `/embed` still opens the picker — sometimes you know the container by where it is
         * rather than by its name, and the picker is a tree. Typing after it searches instead,
         * inline in the same menu, which is the common case (see {@link SlashCommand.search}).
         */
        async apply(view, from, to) {
            // Cleared first: the picker is a modal, and leaving `/embed` on screen behind it
            // looks like the command failed.
            view.dispatch({ changes: { from, to, insert: "" }, selection: { anchor: from } });
            const containerId = await ctx.ui.pickContainer({ title: spec.label });
            if (containerId) {
                await insertRef(ctx, into, view, from, from, containerId, mode);
            }
        },
        search: (query) => findContainers(ctx, into, query, mode),
        insert: (view, from, to, containerId) => insertRef(ctx, into, view, from, to, containerId, mode)
    };
}

/** "Embed a container" and "Reference a container", for any editor with a context behind it. */
export function containerCommands(ctx: ContainerContext, options: ContainerCommandOptions = {}): SlashCommand[] {
    const into = options.containerId ?? ctx.containerId;
    return [
        pickContainerCommand(ctx, into, {
            id: "embed",
            label: "Embed a container",
            keywords: ["insert", "container", "table", "document"],
            mode: "embed"
        }),
        pickContainerCommand(ctx, into, {
            id: "reference",
            label: "Reference a container",
            keywords: ["link", "mention", "badge", "@"],
            mode: "link"
        }),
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
export function offerBlockDrop(view: EditorView, event: DragEvent, prefer?: EmbedMode): void {
    showBlockDropLine(view, dropModeOf(event, prefer) === "link" ? null : insertionLineAt(view, event));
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

export interface ContainerDropOptions extends ContainerCommandOptions {
    /**
     * Refuses a drag this editor should handle itself. The document editor passes one: a block
     * dragged out of *this* page and dropped back into it is a move within one document, which
     * `blockDrag` handles as a text edit, and embedding a page's own section into itself is the one
     * thing that must not become.
     */
    reject?(drag: ContainerDrag): boolean;
    /**
     * What a plain drop leaves — `embed` unless said otherwise, and shift asks for the other one
     * (`dropModeOf`). A page and a table cell pass `link`; a composer keeps the embed, because what it
     * embeds is what goes out with the message.
     */
    prefer?: EmbedMode;
}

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
 * Whether this drag is one we would take, and therefore one the pointer should offer.
 *
 * It also draws the promise. An **embed** is a block, so the promise is a rule between two blocks
 * (ADR 0012); a **reference** is a word, so the promise stays CodeMirror's caret and this takes the
 * rule away — which is what makes shift visibly change the answer while the pointer is still
 * moving, exactly as it already changes the badge.
 */
function offerDrop(ctx: ContainerContext, prefer: EmbedMode | undefined, event: DragEvent, view?: EditorView): boolean {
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
    // `link` for a reference, so the cursor itself changes the moment shift goes down: the browser
    // draws a different badge for each effect, and both are in the sidebar's `effectAllowed`.
    const mode = dropModeOf(event, prefer);
    event.dataTransfer.dropEffect = dropEffectFor(mode);
    if (view) {
        showBlockDropLine(view, mode === "link" ? null : insertionLineAt(view, event));
    }
    return true;
}

/** Puts the dropped container where the pointer was. Answers whether the drop was taken. */
function acceptDrop(
    ctx: ContainerContext,
    into: string,
    options: ContainerDropOptions,
    event: DragEvent,
    view: EditorView
): boolean {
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
    const requested = dropModeOf(event, options.prefer);
    // The line the rule was drawn on, read before it is taken away: the drop lands where the drag
    // said it would, and not one line off because the pointer moved between the last `dragover`
    // and the release.
    const insertLine = requested === "link" ? null : (blockDropLineOf(view) ?? insertionLineAt(view, event));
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
}

/**
 * Dropping a container into the text.
 *
 * The insertion point is the drop point, not the cursor: dragging something to a particular line and
 * having it land where the caret happened to be is the kind of small wrongness that makes an editor
 * feel untrustworthy.
 *
 * **Hold shift for the other of embed and reference.** The two are the same gesture aimed at the
 * same place and differ only in how much of the container comes with it — the whole thing rendered
 * where it stands, or a badge naming it — so making the second one a second gesture (drop, undo, open
 * the slash menu, find the container again) would be asking for the same drag twice. Which one a
 * plain drop gives is the host's {@link ContainerDropOptions.prefer} (`dropModeOf`): a page
 * references, a composer embeds. The `dragover` below says which one is on offer before the mouse
 * comes up, because a modifier whose effect you can only discover by letting go is a modifier nobody
 * presses.
 *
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
export function containerDrop(ctx: ContainerContext, options: ContainerDropOptions = {}): Extension {
    const into = options.containerId ?? ctx.containerId;
    watchLocalDrags();
    const offered = (event: DragEvent, view?: EditorView): boolean => offerDrop(ctx, options.prefer, event, view);
    const accept = (event: DragEvent, view: EditorView): boolean => acceptDrop(ctx, into, options, event, view);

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

/** Files on a clipboard that carries no text. See {@link filePaste} for why text disqualifies it. */
function pastedFiles(data: DataTransfer | null): File[] {
    if (!data || data.files.length === 0 || data.getData("text/plain").trim() !== "") {
        return [];
    }
    return [...data.files];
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
 * Shift means the same thing here as in the editor: the other of embed and reference, around what
 * `prefer` says a plain drop leaves (`dropModeOf`).
 */
export function containerFromDrag(
    event: DragEvent,
    prefer?: EmbedMode
): { containerId: string; mode: EmbedMode } | undefined {
    const drag = draggedContainer(event);
    if (!drag?.containerId) {
        return undefined;
    }
    return { containerId: drag.containerId, mode: dropModeOf(event, prefer) };
}

/** Whether a drag carries a container, for a `dragover` that has to decide whether to accept it. */
export function isContainerDrag(event: DragEvent): boolean {
    return event.dataTransfer?.types.includes(CONTAINER_DRAG_TYPE) === true;
}
