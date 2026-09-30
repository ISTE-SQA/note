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
 * the fact that the cells (ADR 0072) and the drags (ADR 0012) had to work around. They settled it with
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

/**
 * The origin on the commit a step makes when it takes back a write **this peer did not make** — an
 * edit the assistant wrote into a document you have open (ADR 0084).
 *
 * Such a step is an ordinary local edit as far as Loro is concerned: it deletes the assistant's
 * sentence and puts back what stood there, as operations of this peer. So without this prefix the
 * document's own `UndoManager` would record it as a new thing that happened, the redo that should put
 * the assistant's sentence back would be cleared by the very undo that took it away, and Ctrl-Z would
 * alternate between two states for ever. It is the same exclusion {@link SETUP_ORIGIN} exists for, for
 * the same reason: a write that is bookkeeping rather than typing.
 */
export const FOREIGN_ORIGIN = "note-foreign";

/**
 * A step on a page's stack: something that can be run in a direction, and says so when it cannot.
 *
 * **`false` is the important half.** A step can be stale — a document whose editors were unmounted, a
 * manager whose history was trimmed, an incoming edit somebody else has since taken back — and one
 * that answers `false` has nothing to give, so {@link PageScope.step} drops it and tries the one
 * below rather than stopping dead.
 *
 * Two things implement it: {@link UndoHub}, which is text this peer typed, and the step an incoming
 * write leaves behind (`incoming-undo.ts`). The scope does not know the difference, and that is the
 * point of the interface — one order per page, whatever the steps in it are made of.
 */
export interface UndoStep {
    run(action: "undo" | "redo", scope: PageScope | undefined): boolean;
}

interface Registries {
    hubs: WeakMap<LoroDoc, UndoHub>;
    scopes: WeakMap<Element, PageScope>;
    /** The same scopes, by container, so that one survives its view being rebuilt. See {@link scopeFor}. */
    pages: Map<string, PageScope>;
    /** See {@link asIncoming}: set only for the duration of one `import`, never across a tick. */
    incoming?: IncomingWrite;
}

const REGISTRY = "__noteUndoRegistry__";

/**
 * The registries, filled in one field at a time.
 *
 * Not `??= { … }` as a whole, because **the bundles sharing this object are not always the same
 * build**: a plugin's assets are cached by content hash and the shell caches itself (ADR 0002), so a
 * window can hold one copy of this module from before an upgrade and one from after. Whichever runs
 * first makes the object, and a field the other one added would then be missing rather than empty —
 * which is a `TypeError` inside a keystroke, in the half of the product nobody would think to look at.
 */
function registries(): Registries {
    const global = globalThis as unknown as Record<string, Partial<Registries> | undefined>;
    const registry = (global[REGISTRY] ??= {});
    registry.hubs ??= new WeakMap();
    registry.scopes ??= new WeakMap();
    registry.pages ??= new Map();
    return registry as Registries;
}

/**
 * What an arriving update is, when it is something the window may take back.
 *
 * One value, deliberately. It is **not** a provenance channel for edits in general: a colleague's
 * typing, a mirror's write and another person's assistant all arrive here as nothing at all, because
 * Ctrl-Z reaching somebody else's work is the one thing per-peer undo exists to prevent.
 */
export type IncomingWrite = "assistant";

/**
 * Applies an update that arrived from the server, saying what it is while it lands.
 *
 * The shell calls this around `doc.import`, because **Loro cannot carry the answer**: an imported
 * change raises an event with `by: "import"` and an empty origin, and there is no argument to `import`
 * that would fill it in. The bytes themselves say who committed them at the CRDT level (the server's
 * peer) and nothing about whose behalf that was on, which is the question undo asks. So the provenance
 * comes from the frame that carried them, and this is the one place the two meet.
 *
 * Synchronous, and narrow on purpose: Loro delivers subscriptions *during* `import`, so the value is
 * readable exactly by the editors drawing this change and by nobody afterwards.
 */
export function asIncoming<T>(source: IncomingWrite, apply: () => T): T {
    const registry = registries();
    registry.incoming = source;
    try {
        return apply();
    } finally {
        registry.incoming = undefined;
    }
}

/** What the update currently being applied is, or `undefined` outside {@link asIncoming}. */
export function incomingWrite(): IncomingWrite | undefined {
    return registries().incoming;
}

/**
 * What an edit about to be committed is to the undo stack: `typing` may join typing, a `step` stands
 * alone, and an `amend` finishes the step before it. See {@link UndoHub.committing}.
 */
export type CommitKind = "typing" | "step" | "amend";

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
export class UndoHub implements UndoStep {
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
    /** Whether the last edit committed was typing, which is the one thing the next may join. */
    private typing = false;
    /** Whether the commit about to happen amends the step before it. See {@link committing}. */
    private amending = false;

    constructor(
        doc: LoroDoc,
        private readonly mergeInterval: number
    ) {
        this.manager = new UndoManager(doc, {
            mergeInterval,
            excludeOriginPrefixes: [SETUP_ORIGIN, FOREIGN_ORIGIN],
            // Called for **every** commit, including one Loro then merges into the item below it —
            // so a scope can hold more steps for this document than the manager holds items. That is
            // harmless: a surplus step reaches a manager with nothing left, answers false, and
            // `PageScope.step` drops it and moves on. Measured, 2026-09-21. An amendment is known to
            // merge, so it notes nothing: its surplus step would be on top, where it is not harmless.
            onPush: () => {
                if (!this.running && !this.amending) {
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
     * Says, just before an edit is committed, whether it may join the step before it.
     *
     * **Loro merges by the clock alone**: anything committed within `mergeInterval` of the last step
     * becomes part of it. That is right for typing — a word is one step, not five — and wrong for
     * everything else, because a gesture folded into the edit before it is taken back *with* it. The
     * reported shape: paste a picture, remove it from its menu within the second, press Ctrl-Z. The
     * one step being undone was "insert the picture's line, then delete it", whose net effect is a
     * newline — so the undo took a blank line away and the picture never came back. Found as a test
     * that failed one run in four under load, which is where the second got short enough.
     *
     * So the rule CodeMirror's own history keeps: **typing joins typing, and nothing else joins
     * anything.** A paste, a drop, a removal, a width, a menu — each is its own step, and the keystroke
     * after one starts a new step rather than disappearing into it. Set per commit rather than once,
     * because the interval is read when the step is recorded, and what may merge depends on both sides.
     *
     * **An amendment joins the step before it however long ago that was**, and is not a step on the
     * page. It is for an edit the editor makes *in answer to* the person's, and one that has to wait
     * for the server first: a pasted markdown table becoming a table container (`table-import.ts`).
     * As a step of its own, Ctrl-Z took the table back to pipes, the importer saw pipes and made
     * another container, and every undo and redo after that made one more — and a page of thirteen
     * tables was fourteen steps to take back one paste.
     */
    committing(kind: CommitKind): void {
        const typing = kind === "typing";
        // Only when there is a step to finish: amending an empty stack would make a step of its own,
        // and `onPush` would keep it off the page's order, where no Ctrl-Z could reach it.
        this.amending = kind === "amend" && this.manager.canUndo();
        this.manager.setMergeInterval(
            this.amending ? Number.MAX_SAFE_INTEGER : typing && this.typing ? this.mergeInterval : 0
        );
        this.typing = typing;
        if (this.amending) {
            // The interval stays set after the commit, and a write that does not come through an
            // editor — nothing calls this before it — would join the step too, however much later.
            // The commit this is for happens in the same dispatch, so a microtask is after it.
            queueMicrotask(() => {
                this.amending = false;
                this.manager.setMergeInterval(0);
            });
        }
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
 * The order of steps on one page: who can reverse each of them, most recent last.
 *
 * It holds {@link UndoStep}s rather than operations, and that division is the whole reason this is
 * small. What an undo *does* stays where it was — a document's own manager, undoing this peer's
 * operations and leaving a colleague's alone, with the caret carried on Loro cursors. All the scope
 * knows is that the last thing that happened on this page happened over there.
 *
 * The interface rather than the hub, since ADR 0084: an edit the assistant wrote into a document you
 * have open is a step on this page too, and it is not a Loro undo manager — it is one replacement in
 * the text, anchored where it landed. The order is the point, and it is one order.
 */
export class PageScope {
    private readonly undone: UndoStep[] = [];
    private readonly redone: UndoStep[] = [];

    /** A new edit: it goes on top, and everything that had been undone is no longer reachable. */
    noteStep(step: UndoStep): void {
        this.undone.push(step);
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
            const step = from[from.length - 1]!;
            if (step.run(action, this)) {
                from.pop();
                to.push(step);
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

/**
 * How many pages keep their order after their view has gone. See {@link scopeFor}.
 *
 * A bound rather than a tuning knob: an entry is a few references and the cost is trivial, but a map
 * keyed by a string cannot collect itself, and a window that is open for a working week (ADR 0002)
 * would otherwise accumulate one per page anybody ever opened in it.
 */
const remembered = 16;

/**
 * The one stack for this page — **the page, not the element that happens to be drawing it**.
 *
 * It was keyed by the element alone, and that made the order as short-lived as the view. Anything
 * that rebuilds a view starts one: opening the assistant beside a document puts the document in a
 * column, which re-mounts it, and everything typed before that became unreachable by Ctrl-Z while the
 * document's own manager still held every step of it. Measured in a browser on 2026-09-21, while
 * writing the test for ADR 0084 — which had to be arranged around it to pass.
 *
 * So the container is the key where there is one, and the element is only the fast path. Two views of
 * the same page then share an order, which is what they should do and very nearly what they did
 * already: the undo manager belongs to the *document*, so a second view of it has always taken back
 * what was typed in the first.
 *
 * Without a container id — a composer, an editor in a test — it stays per element, which is the
 * behaviour those had.
 */
export function scopeFor(root: Element | undefined): PageScope | undefined {
    if (!root) {
        return undefined;
    }
    const registry = registries();
    const existing = registry.scopes.get(root);
    if (existing) {
        return existing;
    }
    const container = root.getAttribute("data-note-container") ?? undefined;
    const scope = container === undefined ? new PageScope() : scopeOfContainer(registry, container);
    registry.scopes.set(root, scope);
    return scope;
}

/** The order this container's page already had, or a new one; least recently used goes first. */
function scopeOfContainer(registry: Registries, container: string): PageScope {
    const { pages } = registry;
    const scope = pages.get(container) ?? new PageScope();
    // Re-inserted rather than left where it was: a `Map` keeps insertion order, so this is what makes
    // the first key the one nobody has looked at for longest.
    pages.delete(container);
    pages.set(container, scope);
    for (const oldest of pages.keys()) {
        if (pages.size <= remembered) {
            break;
        }
        pages.delete(oldest);
    }
    return scope;
}
