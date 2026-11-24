import { decodeEmbed, encodeEmbed, type EmbedMode } from "@note/editor-model";
import type { ContainerContext, DocumentHandle } from "@note/plugin-api";
import type { EditorState, TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { insertionPosFor } from "./block-drop.js";
import { CONTENT } from "./collab.js";
import type { ContainerCommandOptions } from "./containers.js";

/**
 * Writing `!embed[…]` into text once a gesture has said which container and where: on a line of its
 * own for an embed, inside the sentence for a reference, and downgraded to a reference when an embed
 * would close a ring.
 *
 * A module of its own because every way in — the slash menu, a drop, a paste, a host's box around an
 * editor, a document nobody has open — ends here, and the rules about lines, cards and rings are the
 * same for all of them.
 */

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
export async function resolveMode(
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
export async function placeEmbed(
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
    const before = line.text.slice(0, at - line.from);
    // A reference is a word: dropped at the end of one, it gets the space a typed word would have,
    // or it reads as part of it ("paragraph.[badge]"). Common since a plain drop into a page leaves
    // a reference (2026-11-24), and the end of a line is where a pointer past the text lands.
    const wordGap = mode === "link" && before !== "" && !/\s$/.test(before) ? " " : "";
    const prefix = onACard || (mode === "embed" && before.trim() !== "") ? "\n" : wordGap;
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
 * `containerDrop` (containers.ts) listens on the editor, which is the right target everywhere the editor is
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
 * The counterpart of `containerDrop` (containers.ts) for a drop that landed outside the text: there is no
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
