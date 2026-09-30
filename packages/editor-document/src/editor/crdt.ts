import { Annotation, EditorSelection, Prec, Transaction, type ChangeSpec, type Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { ViewPlugin, keymap, type Command, type PluginValue, type ViewUpdate } from "@codemirror/view";
import type { Cursor, LoroDoc, LoroEventBatch, LoroText } from "loro-crdt";
import { stepFor, type IncomingChange } from "./incoming-undo.js";
import {
    hubFor,
    incomingWrite,
    pageRootOf,
    scopeFor,
    type PageScope,
    type UndoHub,
    type UndoParticipant
} from "./undo-scope.js";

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

/**
 * Marks an edit that finishes the person's last step rather than being one: undo takes both back
 * together, and redo puts both back. For a change the editor makes in answer to one — a pasted table
 * becoming a table container once the server has made it (`table-import.ts`). See
 * `UndoHub.committing`.
 */
export const amendsStep = Annotation.define<boolean>();

/** The origin Loro stamps on the commit an undo or a redo makes. */
const UNDO_ORIGIN = "undo";

/**
 * Which view is running an undo right now, if any.
 *
 * The undo binding puts its own changes into its own view (so the caret can travel with them), so
 * that view's sync binding must not put them in a second time — while every *other* view bound to the
 * same text must, because for them the undo is somebody else's edit. Loro stamps the same origin on
 * both, so the two cases cannot be told apart by the event alone.
 */
let undoingIn: EditorView | undefined;

/** One per binding, so a view can tell its own writes from another view's on the same document. */
let bindings = 0;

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

/**
 * Whether an edit is typing, in CodeMirror's sense — the keystrokes its own history joins into one
 * step. A newline counts (a line typed and ended is one thought); a paste, a drop, a cut, a format and
 * anything dispatched with no user event at all — a menu, a widget — do not.
 */
function isTyping(transaction: Transaction): boolean {
    return (
        transaction.isUserEvent("input.type") ||
        transaction.isUserEvent("delete.backward") ||
        transaction.isUserEvent("delete.forward") ||
        transaction.annotation(Transaction.userEvent) === "input"
    );
}

class SyncBinding implements PluginValue {
    private readonly unsubscribe: () => void;
    /** So a step captured here does not dispatch into a view that has since been taken down. */
    private destroyed = false;
    /**
     * What this binding stamps on its own commits.
     *
     * It used to skip **every** local edit, on the reasoning that this peer's edits are already on
     * screen. That is true of one editor and false of two: since ADR 0083 a document can be embedded
     * in a page and edited there while the same text is open elsewhere, and the other view is this
     * peer too — so it skipped an edit it had never drawn and sat there stale until it was remounted.
     *
     * The question is not "did this peer write it" but "did *I* write it", and this is how it is
     * asked. Everything else — another view here, a colleague, an import from the server, the agent
     * writing through a capability — is a change to draw.
     */
    private readonly origin = `note-editor-${(bindings += 1)}`;

    constructor(
        private readonly view: EditorView,
        private readonly doc: LoroDoc,
        private readonly text: (doc: LoroDoc) => LoroText
    ) {
        this.unsubscribe = doc.subscribe((event) => {
            if (event.origin === this.origin) {
                return;
            }
            // An undo this view is running: its own binding has already dispatched the changes with
            // the caret. Another view's undo falls through and is drawn like any other remote edit.
            if (event.origin === UNDO_ORIGIN && undoingIn === this.view) {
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
            if (changes.length === 0) {
                return;
            }
            // **Before the dispatch, because the view still holds the text as it was**, and what was
            // removed is only there. See {@link noteIncoming}.
            if (event.by === "import") {
                this.noteIncoming(changes);
            }
            this.view.dispatch({ changes, annotations: loroChanges.of("remote") });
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
        this.doc.commit({ origin: this.origin });
    }

    /**
     * Remembers an arriving write as something this page can take back — when it is one (ADR 0084).
     *
     * The rule, and the whole of it: **the assistant's writes, into a container this window has open,
     * and nothing else.** A colleague typing, a mail mirror filling a message and another person's
     * assistant all arrive here as ordinary remote edits and stay that way, because Ctrl-Z reaching
     * somebody else's work is the one thing per-peer undo exists to prevent. The shell is what knows
     * the difference — it reads the frame that carried the bytes — and `asIncoming` is how it says so.
     *
     * Without a page there is nowhere to put the step: a composer, an editor in a test. Those keep the
     * behaviour they had, which is that an incoming write is simply somebody else's.
     */
    private noteIncoming(changes: readonly IncomingChange[]): void {
        // Asked of an `import` only, by the caller. A local commit made *during* one — an extension
        // reacting to the change this is about to draw — is this peer's own work and the document's
        // own manager already has it.
        if (incomingWrite() === undefined) {
            return;
        }
        const scope = scopeFor(pageRootOf(this.view.contentDOM));
        if (!scope) {
            return;
        }
        const step = stepFor(
            this.doc,
            () => this.text(this.doc),
            changes,
            this.view.state.doc,
            (at) => {
                if (!this.destroyed) {
                    this.view.dispatch({ selection: { anchor: at }, scrollIntoView: true });
                }
            }
        );
        if (step) {
            scope.noteStep(step);
        }
    }

    destroy(): void {
        this.destroyed = true;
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
function loroUndo(
    doc: LoroDoc,
    text: (doc: LoroDoc) => LoroText,
    options: LoroUndoOptions = {}
): { extension: Extension; undo: Command; redo: Command } {
    const plugin = ViewPlugin.define((view) => new UndoBinding(view, doc, text, options));
    const step =
        (action: "undo" | "redo"): Command =>
        (view) =>
            view.plugin(plugin)?.step(action) ?? false;
    const undo = step("undo");
    const redo = step("redo");
    return {
        extension: [
            plugin,
            Prec.high(
                keymap.of([
                    { key: "Mod-z", run: undo, preventDefault: true },
                    { key: "Mod-y", mac: "Mod-Shift-z", run: redo, preventDefault: true },
                    { key: "Mod-Shift-z", run: redo, preventDefault: true }
                ])
            )
        ],
        undo,
        redo
    };
}

/**
 * One editor's half of undo: the caret, the diff, and the transaction that carries both.
 *
 * The *stack* is not here any more (ADR 0084). The manager belongs to the document and is shared with
 * every other editor bound to it — a table's cells are a dozen editors over one document, and a
 * manager each meant each of them recorded the others' operations. The **order** of steps belongs to
 * the page, so that Ctrl-Z in the prose takes back the word just typed in a cell if that is what
 * happened last. What is left in this class is everything that is genuinely a view's.
 */
class UndoBinding implements PluginValue, UndoParticipant {
    private readonly hub: UndoHub;
    private readonly unsubscribe: () => void;

    /** The diff the running undo or redo produced, waiting to go into the view with its caret. */
    private applied: ChangeSpec[] = [];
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
        this.hub = hubFor(doc, options.mergeInterval ?? 1000);
        this.hub.join(this);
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
        if (update.docChanged && !update.transactions.some((transaction) => transaction.annotation(loroChanges))) {
            // This editor is the one writing, so it is the one the shared manager should ask for a
            // caret when the step it is about to record is pushed.
            this.hub.editing(this);
            // And whether what it is about to record may join the step before, which only typing may,
            // and an amendment must (`UndoHub.committing`). Said here because this runs just ahead of
            // the commit.
            this.hub.committing(
                update.transactions.some((transaction) => transaction.annotation(amendsStep))
                    ? "amend"
                    : update.transactions.every(isTyping)
                      ? "typing"
                      : "step"
            );
        }
    }

    /** The page this editor is on, resolved from where it is drawn rather than from what it is bound to. */
    scope(): PageScope | undefined {
        return scopeFor(pageRootOf(this.view.contentDOM));
    }

    cursors(): Cursor[] {
        return this.handing ?? this.before;
    }

    focused(): boolean {
        return this.view.hasFocus;
    }

    /**
     * `Ctrl-Z`: the next step **on this page**, wherever it landed.
     *
     * With no page — a composer, a test — this is the document's own history and behaves as it always
     * did. On a page the scope decides whose turn it is and calls {@link runStep} on the editor that
     * should show it, which may well be one in another plugin's bundle.
     */
    step(action: "undo" | "redo"): boolean {
        const scope = this.scope();
        return scope ? scope.step(action) : this.hub.run(action, undefined);
    }

    runStep(action: "undo" | "redo"): boolean {
        const manager = this.hub.manager;
        if (action === "undo" ? !manager.canUndo() : !manager.canRedo()) {
            return false;
        }
        this.applied = [];
        // What the *opposite* stack should restore: where the caret is now, read against the document
        // as it stands before the operation moves it.
        this.handing = cursorsOf(this.text(this.doc), this.view.state.selection.main);
        // Says which view is undoing, so this view's sync binding stands back while every other view
        // bound to the same text draws the change as the remote edit it is to them.
        undoingIn = this.view;
        try {
            if (!(action === "undo" ? manager.undo() : manager.redo())) {
                return false;
            }
        } finally {
            this.handing = undefined;
            undoingIn = undefined;
        }

        const changes = this.applied;
        const selection = this.selectionOf(this.hub.takePopped()) ?? derivedSelection(changes);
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
        this.hub.leave(this);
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
function changesOf(event: LoroEventBatch, text: LoroText): IncomingChange[] {
    const changes: IncomingChange[] = [];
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
    return loroCollabWith(doc, text, options).extension;
}

/** The binding, and the two commands its keymap runs. See {@link loroCollabWith}. */
export interface LoroCollab {
    extension: Extension;
    undo: Command;
    redo: Command;
}

/**
 * The same binding, with its undo and redo reachable by something other than a key.
 *
 * For a surface where **the keyboard is not the only way to undo**. The HyLiMo plugin is the case
 * that asked for it: a diagram's canvas is a second editor onto the same text, and Ctrl-Z pressed
 * over the picture arrives as a message from the language server rather than as a key in the code
 * editor — so it needs the command, not the binding. Handing back the command rather than exposing
 * the undo manager keeps the ordering guarantee above intact: whatever calls this still gets one
 * extension, in one order, and cannot take half of it.
 */
export function loroCollabWith(
    doc: LoroDoc,
    text: (doc: LoroDoc) => LoroText,
    options: LoroUndoOptions = {}
): LoroCollab {
    const undoBinding = loroUndo(doc, text, options);
    return {
        extension: [undoBinding.extension, loroSync(doc, text)],
        undo: undoBinding.undo,
        redo: undoBinding.redo
    };
}
