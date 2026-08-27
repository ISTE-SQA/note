import type { Cursor, LoroDoc } from "loro-crdt";
import { UndoManager } from "loro-crdt";

/**
 * One undo stack per page, across every document on it (ADR 0084).
 *
 * ## The two things that were wrong
 *
 * **A manager per editor.** `UndoBinding` built an `UndoManager` of its own, which was right when a
 * document was one editor and became a hazard the day a cell became one (ADR 0072): every cell editor
 * built a manager over the *table's* document, and each of them records every local operation on it.
 * So undo in one cell could take back an edit made in another, and two managers could both be sure a
 * step was theirs. Nobody had reported it; it was one keystroke away. Hence {@link UndoHub}: one
 * manager per document, shared by every editor bound to it, whichever of them happens to be typing.
 *
 * **A stack per document.** A page and a table on it are two documents, so Ctrl-Z in the prose could
 * not reach a cell and Ctrl-Z in a cell could not reach the prose — which is what was reported. Hence
 * {@link PageScope}: one order of steps across every document on a page, holding the hubs rather than
 * the operations, so each document's manager still decides *what* an undo means and the scope only
 * decides *whose turn it is*.
 *
 * ## Why these live on `globalThis`
 *
 * A page and a table on it are drawn by two plugin bundles, each with its own copy of this module —
 * the fact that ADR 0077, ADR 0079 and ADR 0082 all had to work around. Those three settled it with
 * an event on `document`, and that instrument is wrong here.
 *
 * It is wrong because a stack is **state with a history**, and a broadcast only carries the present.
 * Every announcement would have to be heard by every participant to keep the replicas equal, and an
 * editor mounted after ten edits — a cell scrolled into view, a table embedded a minute ago — has
 * heard none of them. Its replica would be short, its idea of whose turn it is would differ from
 * everybody else's, and the disagreement would show up as an undo that took back the wrong thing.
 * There is no late-join repair that is not just "ask somebody", which is a registry with extra steps.
 *
 * So the registries are keyed in one place all the bundles can see. This is not a platform contract:
 * nothing is published, nothing is named that another plugin could call, and the key is the document
 * or the element itself. It is the deduplication of a per-document singleton that was only ever
 * duplicated by an accident of bundling.
 */

/**
 * The origin a write carries when it is **setting the document up rather than changing it**, and the
 * reason there is such a thing.
 *
 * A CodeMirror view binds to a container and cannot be handed one later, so an editor over a table
 * cell has to *make* that cell's text before it can mount — and a grid with no rows in it has to be
 * given some. Nobody typed any of that. Left unmarked it is recorded like any other local operation,
 * and mounting a three-by-three table put twenty-nine steps on the page's undo stack before a person
 * had touched it: Ctrl-Z walked back through invisible scaffolding instead of reaching the paragraph
 * above. Measured in a browser on 2026-08-27, which is the only place it could be seen — the pushes
 * happen at mount and no test that builds a document by hand performs them.
 *
 * It is a **prefix**, so a caller may say more about which setup it was; `excludeOriginPrefixes` keeps
 * every one of them off the stack. Distinct from the `note-editor-*` origins a binding stamps on its
 * own edits, which are exactly what undo is for.
 *
 * Writers outside this package repeat the literal rather than importing it — `packages/plugins/table`
 * cannot depend on this one, whose service half runs under node with no DOM — and a test there holds
 * the two together.
 */
export const SETUP_ORIGIN = "note-setup";

interface Registries {
    hubs: WeakMap<LoroDoc, UndoHub>;
    scopes: WeakMap<Element, PageScope>;
}

const REGISTRY = "__noteUndoRegistry__";

function registries(): Registries {
    const global = globalThis as unknown as Record<string, Registries | undefined>;
    return (global[REGISTRY] ??= { hubs: new WeakMap(), scopes: new WeakMap() });
}

/**
 * What a hub needs from an editor bound to its document.
 *
 * Implemented by `UndoBinding`, which keeps the parts that are genuinely a view's: the caret, the diff
 * an operation produced, and the transaction that carries both into CodeMirror.
 */
export interface UndoParticipant {
    /** The page this editor is on, or `undefined` for one that is not on a page at all. */
    scope(): PageScope | undefined;
    /** Where the caret is, as cursors to be restored by whatever undoes this step. */
    cursors(): Cursor[];
    /** Runs one operation and puts its changes and its caret into this editor. */
    runStep(action: "undo" | "redo"): boolean;
    /** Whether this editor currently has focus, which is how a hub picks between several. */
    focused(): boolean;
}

/**
 * The undo manager for one document, and the editors bound to it.
 *
 * The manager's `onPush` has to answer with the caret of whoever is editing, and that is a *view's*
 * question with several possible answers — so the hub keeps the set and asks the one that is doing
 * the work. `active` is the last editor to have changed the document, which is the right answer
 * during the push that change causes; focus is the tie-breaker for everything else.
 */
export class UndoHub {
    readonly manager: UndoManager;
    private readonly participants = new Set<UndoParticipant>();
    private active: UndoParticipant | undefined;
    /**
     * Whether an undo or a redo is running right now.
     *
     * An operation pushes its own counterpart onto the opposite stack, so `onPush` fires during one.
     * That push is the step moving between stacks — the scope is already moving it — and noting it as
     * a new edit would both duplicate it and clear the redo stack in the middle of a redo.
     */
    private running = false;
    /** The caret the item just popped off a stack asks to be restored to. */
    private popped: Cursor[] = [];

    constructor(doc: LoroDoc, mergeInterval: number) {
        this.manager = new UndoManager(doc, {
            mergeInterval,
            excludeOriginPrefixes: [SETUP_ORIGIN],
            onPush: () => {
                if (!this.running) {
                    this.active?.scope()?.noteStep(this);
                }
                return { value: null, cursors: this.active?.cursors() ?? [] };
            },
            onPop: (_isUndo, item) => {
                // Kept here rather than handed straight to a participant, because the manager is
                // shared and the callback cannot say which editor asked. Whoever called `run` takes
                // it out again the moment the operation returns.
                this.popped = item.cursors;
            }
        });
    }

    join(participant: UndoParticipant): void {
        this.participants.add(participant);
    }

    leave(participant: UndoParticipant): void {
        this.participants.delete(participant);
        if (this.active === participant) {
            this.active = undefined;
        }
    }

    /** The cursors of the item last popped, read once by whoever ran the operation that popped it. */
    takePopped(): Cursor[] {
        const cursors = this.popped;
        this.popped = [];
        return cursors;
    }

    /** Said by an editor as it writes into the document, so `onPush` can ask the right one for a caret. */
    editing(participant: UndoParticipant): void {
        this.active = participant;
    }

    /**
     * Runs one operation, in whichever editor should show it.
     *
     * The one with focus, because that is where the person is looking; failing that the last one to
     * have typed; failing that any of them, which is the case where a cell was edited and the caret
     * has since gone somewhere else entirely. **False when there is none left**: a document whose
     * editors have all been unmounted can still be at the top of a scope's stack, and the scope reads
     * a `false` here as "that one is gone" and moves on.
     */
    run(action: "undo" | "redo", scope: PageScope | undefined): boolean {
        const here = [...this.participants].filter((participant) => participant.scope() === scope);
        const candidates = here.length > 0 ? here : [...this.participants];
        const chosen =
            candidates.find((participant) => participant.focused()) ??
            (this.active && candidates.includes(this.active) ? this.active : candidates[0]);
        if (!chosen) {
            return false;
        }
        this.running = true;
        try {
            return chosen.runStep(action);
        } finally {
            this.running = false;
        }
    }
}

/**
 * The order of steps on one page: which document each of them landed in, most recent last.
 *
 * It holds hubs rather than operations, and that division is the whole reason this is small. What an
 * undo *does* stays where it was — a document's own manager, undoing this peer's operations and
 * leaving a colleague's alone, with the caret carried on Loro cursors. All the scope knows is that the
 * last thing that happened on this page happened over there.
 */
export class PageScope {
    private readonly undone: UndoHub[] = [];
    private readonly redone: UndoHub[] = [];

    /** A new edit: it goes on top, and everything that had been undone is no longer reachable. */
    noteStep(hub: UndoHub): void {
        this.undone.push(hub);
        this.redone.length = 0;
    }

    /**
     * Undoes or redoes the next step on this page, wherever it belongs.
     *
     * The loop is not defensive tidying, it is the correctness of the thing: an entry can be stale —
     * a table whose editors were unmounted, a manager whose history was trimmed, a step already taken
     * back by a colleague — and a hub that answers `false` has nothing to give. Dropping it and trying
     * the one below is what makes Ctrl-Z keep working down a page whose earlier steps are gone, rather
     * than stopping dead at the first hole.
     */
    step(action: "undo" | "redo"): boolean {
        const from = action === "undo" ? this.undone : this.redone;
        const to = action === "undo" ? this.redone : this.undone;
        while (from.length > 0) {
            const hub = from[from.length - 1]!;
            if (hub.run(action, this)) {
                from.pop();
                to.push(hub);
                return true;
            }
            from.pop();
        }
        return false;
    }
}

/** The one manager for this document, made on first use and kept for as long as the document lives. */
export function hubFor(doc: LoroDoc, mergeInterval: number): UndoHub {
    const { hubs } = registries();
    const existing = hubs.get(doc);
    if (existing) {
        return existing;
    }
    const hub = new UndoHub(doc, mergeInterval);
    hubs.set(doc, hub);
    return hub;
}

/**
 * The element that stands for the page this node is drawn on, or `undefined` when it is not on one.
 *
 * The climb is `sharesAPage`'s, with somewhere to stop: the shell marks every view that is a page in
 * its own right — a tab, an embedded document — with `data-note-page`, and leaves the mark off a
 * *block*, which is a table made on this page and filed under it (ADR 0084). So the first marked
 * ancestor is the page, an editor in a cell reaches the same one as the prose above it, and an editor
 * inside an embedded document stops at that document instead.
 *
 * `undefined` is a real answer and not a failure: a composer bound to a draft, an editor in a test.
 * Those keep the behaviour they had, which is one stack per document.
 */
export function pageRootOf(node: Node): Element | undefined {
    let current: Node | null = node;
    while (current) {
        if (current instanceof Element && current.hasAttribute("data-note-page")) {
            return current;
        }
        const parent: Node | null = current.parentNode;
        if (parent) {
            current = parent;
            continue;
        }
        const root = current.getRootNode();
        current = root instanceof ShadowRoot ? root.host : null;
    }
    return undefined;
}

/** The one stack for this page, made on first use and kept for as long as the element lives. */
export function scopeFor(root: Element | undefined): PageScope | undefined {
    if (!root) {
        return undefined;
    }
    const { scopes } = registries();
    const existing = scopes.get(root);
    if (existing) {
        return existing;
    }
    const scope = new PageScope();
    scopes.set(root, scope);
    return scope;
}
