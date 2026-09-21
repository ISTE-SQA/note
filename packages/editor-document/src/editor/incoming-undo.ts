import type { Cursor, LoroDoc, LoroText } from "loro-crdt";
import { FOREIGN_ORIGIN, type UndoStep } from "./undo-scope.js";

/**
 * Taking back a write **somebody else's peer made into a document you have open** — in practice, the
 * assistant's (ADR 0204).
 *
 * ## Why Loro cannot do this one
 *
 * An `UndoManager` is per peer by construction: it records this peer's operations and deliberately
 * leaves everybody else's alone, which is the whole reason two people can type in one paragraph
 * without taking back each other's sentences. The assistant writes through the server, as the server's
 * peer, so its edit is somebody else's as far as that manager is concerned and there is no API that
 * would make it mine.
 *
 * So the step is built by hand, out of what the arriving change says it did. It is a plain edit of the
 * text — delete what was written, put back what stood there — made as **this** peer's operations, and
 * therefore shipped, merged and seen by everybody exactly like any other typing.
 *
 * ## Anchored, not positioned
 *
 * The step is made when the write lands and run when a key is pressed, and between those two moments
 * the document can move: a colleague types a paragraph above, the page collects a picture, you edit
 * somewhere else. An offset saved at the first moment means something different at the second, so
 * each replacement is anchored on a Loro {@link Cursor} — the same instrument the caret uses — and
 * resolved when the step runs.
 *
 * Anchoring is not enough on its own, so the step **also checks that what it is about to remove is
 * still there**, character for character. That check is what makes a second window's copy of the same
 * step harmless: whoever presses first takes the sentence back, and everybody else's step finds it
 * gone, answers `false`, and is walked past.
 */

/** One replacement, as the text stands after the write that is being remembered. */
interface Anchored {
    /** Where what was written starts, carried along by everything that happens after it. */
    at: Cursor;
    /** What stood there before, which taking this back puts back. */
    had: string;
    /** What the write put there: removed by an undo, and the proof that this step still applies. */
    put: string;
}

/**
 * One incoming write, ready to be taken back — and, once taken back, to be put back again.
 *
 * It flips each time it runs: an undo leaves behind exactly the step that would redo it, anchored at
 * what it has just written. The scope decides which direction is next, so this does not have to.
 */
export class IncomingStep implements UndoStep {
    constructor(
        private readonly doc: LoroDoc,
        private readonly text: () => LoroText,
        private edits: readonly Anchored[],
        /** Puts the caret where the step landed, in the editor it was captured in. */
        private readonly reveal: (at: number) => void
    ) {}

    run(): boolean {
        const text = this.text();
        const source = text.toString();
        const planned: { at: number; edit: Anchored }[] = [];
        for (const edit of this.edits) {
            const at = this.offsetOf(edit.at);
            // Gone, moved or rewritten since: not this step's text any more. Answering `false` hands
            // the press on to the step below rather than editing something nobody asked about.
            if (at === undefined || source.slice(at, at + edit.put.length) !== edit.put) {
                return false;
            }
            planned.push({ at, edit });
        }
        if (planned.length === 0) {
            return false;
        }
        // Left to right with a running shift, so each replacement is applied at where it is *now*
        // rather than where it was before the ones before it changed the length of the text.
        planned.sort((first, second) => first.at - second.at);
        let shift = 0;
        const landed: number[] = [];
        for (const { at, edit } of planned) {
            const position = at + shift;
            if (edit.put.length > 0) {
                text.delete(position, edit.put.length);
            }
            if (edit.had.length > 0) {
                text.insert(position, edit.had);
            }
            landed.push(position);
            shift += edit.had.length - edit.put.length;
        }
        // The origin keeps this off the document's own undo manager: it is a step the *page* holds,
        // and recording it a second time would clear the redo that is the other half of this one.
        this.doc.commit({ origin: FOREIGN_ORIGIN });

        this.edits = planned.map(({ edit }, index) => ({
            // Loro answers for every position in range; the old anchor is the same place if it ever
            // does not, and a step that cannot be anchored is refused the next time rather than now.
            at: text.getCursor(landed[index]!) ?? edit.at,
            had: edit.put,
            put: edit.had
        }));
        this.reveal(landed[0]!);
        return true;
    }

    /** Where a cursor points now, or `undefined` if it cannot say — a deleted anchor, a wrong document. */
    private offsetOf(cursor: Cursor): number | undefined {
        try {
            return this.doc.getCursorPos(cursor)?.offset;
        } catch {
            return undefined;
        }
    }
}

/** A change an arriving write made, in the positions of the text **before** it landed. */
export interface IncomingChange {
    from: number;
    to: number;
    insert?: string;
}

/**
 * The step an arriving write leaves behind, or `undefined` when it cannot be anchored.
 *
 * `before` is the text as it stood a moment ago, which is where the *removed* characters are: the
 * change itself says only how many of them there were, and an undo that could not say what it was
 * putting back would not be one.
 */
export function stepFor(
    doc: LoroDoc,
    text: () => LoroText,
    changes: readonly IncomingChange[],
    before: { sliceString(from: number, to: number): string },
    reveal: (at: number) => void
): IncomingStep | undefined {
    const anchored: Anchored[] = [];
    const target = text();
    let shift = 0;
    for (const change of changes) {
        const put = change.insert ?? "";
        // `change.from` counts in the old text and the cursor has to be taken in the new one, which
        // is what the shift is: everything the earlier changes added, less everything they removed.
        const at = target.getCursor(change.from + shift);
        if (!at) {
            return undefined;
        }
        anchored.push({ at, had: before.sliceString(change.from, change.to), put });
        shift += put.length - (change.to - change.from);
    }
    return anchored.length > 0 ? new IncomingStep(doc, text, anchored, reveal) : undefined;
}
