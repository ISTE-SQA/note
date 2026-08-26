import { encodeEmbed, type EmbedMode } from "@note/editor-model";
import type { ContainerContext, DocumentHandle } from "@note/plugin-api";
import { CONTAINER_DRAG_TYPE, decodeContainerDrag, type ContainerDrag } from "@note/protocol";
import type { Extension } from "@codemirror/state";
import { EditorView, ViewPlugin } from "@codemirror/view";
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
    at: number,
    containerId: string,
    requested: EmbedMode
): Promise<void> {
    const mode = await resolveMode(ctx, into, containerId, requested);
    const line = view.state.doc.lineAt(at);
    const prefix = mode === "embed" && line.text.slice(0, at - line.from).trim() !== "" ? "\n" : "";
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

    /** Whether this drag is one we would take, and therefore one the pointer should offer. */
    const offered = (event: DragEvent): boolean => {
        if (!event.dataTransfer?.types.includes(CONTAINER_DRAG_TYPE)) {
            return false;
        }
        event.preventDefault();
        // `link`, so the cursor itself changes the moment shift goes down: the browser draws a
        // different badge for each effect, and both are in the sidebar's `effectAllowed`.
        event.dataTransfer.dropEffect = event.shiftKey ? "link" : "copy";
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

        void placeEmbed(ctx, into, view, at, containerId, requested);
        return true;
    };

    return [
        EditorView.domEventHandlers({
            dragover: (event) => offered(event),
            drop: (event, view) => accept(event, view)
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
    offered: (event: DragEvent) => boolean,
    accept: (event: DragEvent, view: EditorView) => boolean
): Extension {
    return ViewPlugin.define((view) => {
        const outside = (event: DragEvent): boolean => {
            const target = event.target;
            return !(target instanceof Node) || !view.contentDOM.contains(target);
        };
        const onDragOver = (event: DragEvent): void => {
            if (outside(event)) {
                offered(event);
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
