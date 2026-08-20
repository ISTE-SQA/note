import { Annotation, EditorSelection, Prec, type ChangeSpec, type Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { ViewPlugin, keymap, type Command, type PluginValue, type ViewUpdate } from "@codemirror/view";
import type { Cursor, LoroDoc, LoroEventBatch, LoroText } from "loro-crdt";
import { UndoManager } from "loro-crdt";

/**
 * The binding between a CodeMirror view and a Loro text container: the CRDT *is* the document.
 *
 * ### Why this is ours
 *
 * `loro-codemirror` does this, and its sync half is what this file's sync half is. Its undo half is
 * not recoverable, because of where it puts the work: undo is a `StateEffect` handled inside a
 * `StateField.update`, which is a pure function called while the *next* editor state is being
 * computed. Loro applies the inverse operations there and then, its subscriber fires synchronously,
 * and the subscriber calls `view.dispatch` — a second transaction, opened inside the first one, from
 * a state that is about to be replaced. What CodeMirror does with that is not defined; what it did
 * here was drop the undo's text changes on the floor while still moving the caret, so Ctrl-Z looked
 * like it had done nothing except jump the cursor somewhere strange.
 *
 * The caret was wrong for a second reason even where the text did land: the selection arrived in its
 * own `setTimeout(0)` dispatch, one frame after the changes, so it was first mapped through them and
 * then overwritten. And redo restored the *undo's* caret, because the position it saved was read out
 * of the view after the undo had already moved it.
 *
 * So: the operation is run from a command rather than from inside a transaction, the diff it produces
 * is collected rather than dispatched, and the changes and the selection go into the editor as **one**
 * transaction. That is also the only arrangement in which the caret can be right, because a selection
 * dispatched separately from the changes is a selection CodeMirror has already mapped.
 *
 * ### What the CRDT is asked for, and what it is not
 *
 * Undo here is Loro's, not CodeMirror's: it undoes *this peer's* operations, so pressing Ctrl-Z in a
 * document two people are typing in takes back your paragraph and leaves theirs alone. CodeMirror's
 * own history cannot do that — it has one linear stack of everything that happened to the text — and
 * that is why `setup.ts` turns it off whenever there is a document behind the editor.
 *
 * The caret positions are Loro `Cursor`s rather than offsets, for the same reason: an offset saved
 * before a colleague typed two paragraphs above you points at the wrong line by the time you undo.
 * A cursor is anchored to a character, and the undo manager carries it forward over everything that
 * happened in between.
 */

/**
 * Where a transaction's changes came from. Absent means the person typed them, which is the only
 * case the CRDT has to be told about.
 */
export const loroChanges = Annotation.define<"remote" | "undo">();

/** The origin Loro stamps on the commit an undo or a redo makes. */
const UNDO_ORIGIN = "undo";

/**
 * Keeps the view and the container equal, in both directions.
 *
 * Local edits are written into the CRDT and committed on the same tick, so the document layer ships
 * them immediately; remote ones arrive as an event and are dispatched into the view as a change.
 * Neither direction loops, because a transaction that came from the CRDT is annotated and skipped.
 */
function loroSync(doc: LoroDoc, text: (doc: LoroDoc) => LoroText): Extension {
    return ViewPlugin.define((view) => new SyncBinding(view, doc, text));
}

class SyncBinding implements PluginValue {
    private readonly unsubscribe: () => void;

    constructor(
        private readonly view: EditorView,
        private readonly doc: LoroDoc,
        private readonly text: (doc: LoroDoc) => LoroText
    ) {
        this.unsubscribe = doc.subscribe((event) => {
            // `local` is this peer, and this peer's edits are already on screen — including an undo,
            // which the undo binding dispatches itself so that the caret can travel with the change.
            if (event.by === "local") {
                return;
            }
            if (event.by === "checkout") {
                // A checkout is a jump to another version rather than a diff from this one. Nothing
                // says what moved, so the whole text is replaced; nobody in this product does it yet.
                this.view.dispatch({
                    changes: { from: 0, to: this.view.state.doc.length, insert: this.text(this.doc).toString() },
                    annotations: loroChanges.of("remote")
                });
                return;
            }
            const changes = changesOf(event, this.text(this.doc));
            if (changes.length > 0) {
                this.view.dispatch({ changes, annotations: loroChanges.of("remote") });
            }
        });
    }

    update(update: ViewUpdate): void {
        if (!update.docChanged || update.transactions.some((transaction) => transaction.annotation(loroChanges))) {
            return;
        }
        const text = this.text(this.doc);
        // `iterChanges` reports positions in the document as it was; the CRDT is being edited as we
        // go, so each edit shifts everything after it by what the previous ones added or removed.
        let shift = 0;
        update.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
            const insert = inserted.toString();
            if (toA > fromA) {
                text.delete(fromA + shift, toA - fromA);
            }
            if (insert.length > 0) {
                text.insert(fromA + shift, insert);
            }
            shift += insert.length - (toA - fromA);
        });
        this.doc.commit();
    }

    destroy(): void {
        this.unsubscribe();
    }
}

export interface LoroUndoOptions {
    /**
     * How long a burst of typing keeps merging into one undo step, in milliseconds. Loro's own
     * default is a second, which is what a person means by "take back what I was just typing".
     */
    mergeInterval?: number;
}

/**
 * Undo and redo over the CRDT, with the caret where it was.
 *
 * Returns the binding and its keymap at `Prec.high`, so it wins over the default keymap's
 * `historyKeymap` if both are ever installed.
 */
function loroUndo(doc: LoroDoc, text: (doc: LoroDoc) => LoroText, options: LoroUndoOptions = {}): Extension {
    const plugin = ViewPlugin.define((view) => new UndoBinding(view, doc, text, options));
    const step =
        (action: "undo" | "redo"): Command =>
        (view) =>
            view.plugin(plugin)?.step(action) ?? false;
    return [
        plugin,
        Prec.high(
            keymap.of([
                { key: "Mod-z", run: step("undo"), preventDefault: true },
                { key: "Mod-y", mac: "Mod-Shift-z", run: step("redo"), preventDefault: true },
                { key: "Mod-Shift-z", run: step("redo"), preventDefault: true }
            ])
        )
    ];
}

class UndoBinding implements PluginValue {
    private readonly manager: UndoManager;
    private readonly unsubscribe: () => void;

    /** The diff the running undo or redo produced, waiting to go into the view with its caret. */
    private applied: ChangeSpec[] = [];
    /** The caret the item just popped off a stack asks to be restored to. */
    private restore: Cursor[] = [];
    /** Where the caret was before the edit being recorded — what undoing it should go back to. */
    private before: Cursor[] = [];
    /** The same, for the item an undo or a redo is pushing onto the opposite stack. */
    private handing: Cursor[] | undefined;

    constructor(
        private readonly view: EditorView,
        private readonly doc: LoroDoc,
        private readonly text: (doc: LoroDoc) => LoroText,
        options: LoroUndoOptions
    ) {
        this.manager = new UndoManager(doc, {
            mergeInterval: options.mergeInterval ?? 1000,
            onPush: (_isUndo, _range) => ({ value: null, cursors: this.handing ?? this.before }),
            onPop: (_isUndo, item) => {
                this.restore = item.cursors;
            }
        });
        this.unsubscribe = doc.subscribe((event) => {
            if (event.origin !== UNDO_ORIGIN) {
                return;
            }
            this.applied = changesOf(event, this.text(this.doc));
        });
    }

    /**
     * The caret as it stood *before* the transaction now being processed.
     *
     * This runs ahead of {@link SyncBinding.update} — the extensions are ordered so — which is what
     * makes it right: the CRDT has not been touched yet, so the offsets of the old selection still
     * mean what they say, and the cursors taken from them survive the edit that is about to happen.
     */
    update(update: ViewUpdate): void {
        if (update.docChanged || update.selectionSet) {
            this.before = cursorsOf(this.text(this.doc), update.startState.selection.main);
        }
    }

    step(action: "undo" | "redo"): boolean {
        const manager = this.manager;
        if (action === "undo" ? !manager.canUndo() : !manager.canRedo()) {
            return false;
        }
        this.applied = [];
        this.restore = [];
        // What the *opposite* stack should restore: where the caret is now, read against the document
        // as it stands before the operation moves it.
        this.handing = cursorsOf(this.text(this.doc), this.view.state.selection.main);
        try {
            if (!(action === "undo" ? manager.undo() : manager.redo())) {
                return false;
            }
        } finally {
            this.handing = undefined;
        }

        const changes = this.applied;
        const selection = this.selectionOf(this.restore) ?? derivedSelection(changes);
        this.view.dispatch({
            changes,
            ...(selection ? { selection, scrollIntoView: true } : {}),
            annotations: loroChanges.of("undo")
        });
        return true;
    }

    /** The popped cursors as a selection, resolved against the document the operation left behind. */
    private selectionOf(cursors: Cursor[]): EditorSelection | undefined {
        const anchor = cursors[0] ? this.doc.getCursorPos(cursors[0])?.offset : undefined;
        if (anchor === undefined) {
            return undefined;
        }
        const head = cursors[1] ? (this.doc.getCursorPos(cursors[1])?.offset ?? anchor) : anchor;
        return EditorSelection.single(anchor, head);
    }

    destroy(): void {
        this.unsubscribe();
    }
}

/** A selection as two cursors, anchored in the text so that later edits carry them along. */
function cursorsOf(text: LoroText, range: { anchor: number; head: number }): Cursor[] {
    const anchor = text.getCursor(range.anchor);
    if (!anchor) {
        return [];
    }
    const head = range.head === range.anchor ? anchor : text.getCursor(range.head);
    return head ? [anchor, head] : [anchor];
}

/**
 * The caret to use when the CRDT could not say — at the end of what was written, or at the start of
 * what was taken away, which is where a person's eye already is.
 */
function derivedSelection(changes: ChangeSpec[]): EditorSelection | undefined {
    const last = changes[changes.length - 1];
    if (!last || Array.isArray(last) || !("from" in last)) {
        return undefined;
    }
    const insert = typeof last.insert === "string" ? last.insert.length : 0;
    return EditorSelection.single(last.from + insert);
}

/**
 * A Loro text diff as CodeMirror changes.
 *
 * Positions are in the document *before* the change, which is what a `ChangeSpec` means: `retain` and
 * `delete` walk that document forward, and an insertion does not move it.
 */
function changesOf(event: LoroEventBatch, text: LoroText): ChangeSpec[] {
    const changes: ChangeSpec[] = [];
    for (const { diff, target } of event.events) {
        if (diff.type !== "text" || target !== text.id) {
            continue;
        }
        let at = 0;
        for (const delta of diff.diff) {
            if (delta.insert !== undefined) {
                changes.push({ from: at, to: at, insert: delta.insert });
            } else if (delta.delete !== undefined) {
                changes.push({ from: at, to: at + delta.delete });
                at += delta.delete;
            } else if (delta.retain !== undefined) {
                at += delta.retain;
            }
        }
    }
    return changes;
}

/**
 * The whole binding: the text stays equal to the container, and Ctrl-Z takes back what this peer
 * wrote without touching what anybody else did.
 *
 * One function rather than two exports because the **order matters** and is not obvious. The undo
 * binding reads the caret out of `update.startState` and turns it into cursors, which only means what
 * it should while the CRDT is still holding the old text — so it has to see the update before the
 * sync binding writes the new text in. CodeMirror runs view plugins in the order their extensions
 * appear, and this is that order, kept in one place where it can be explained.
 */
export function loroCollab(doc: LoroDoc, text: (doc: LoroDoc) => LoroText, options: LoroUndoOptions = {}): Extension {
    return [loroUndo(doc, text, options), loroSync(doc, text)];
}
