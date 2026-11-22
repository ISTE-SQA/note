import {
    readBackground,
    readElements,
    readStamps,
    writeBackground,
    writeElements,
    type StoredElement
} from "./scene.js";
import type { SceneFiles } from "./files.js";
import { CaptureUpdateAction, reconcileElements } from "@excalidraw/excalidraw";
import type { OrderedExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type { RemoteExcalidrawElement } from "@excalidraw/excalidraw/data/reconcile";
import type { AppState, BinaryFiles, ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import type { DocumentHandle, PluginLogger } from "@note/plugin-api";

/**
 * The two-way binding between one Loro document and one running Excalidraw (D14).
 *
 * ```
 *   onChange ──▶ diff against what we stored ──▶ Loro ──▶ socket
 *   socket ──▶ Loro ──▶ reconcileElements(local, remote) ──▶ updateScene
 * ```
 *
 * ## Why `reconcileElements` rather than a merge of our own
 *
 * Loro converges the *document* — every peer ends up with the same bytes — but converging a drawing
 * needs one more decision the CRDT cannot make: when two people move the same rectangle at once, one
 * of the two positions has to win *whole*. Excalidraw stamps every mutation with `version` and
 * `versionNonce` for exactly that, and ships the function that reads them. It also knows the thing no
 * generic merge can: that an element the user is *currently* resizing, dragging or typing into must
 * never be replaced under their hands, however new the other version is.
 *
 * So the split is: Loro decides what everyone has, Excalidraw decides what everyone sees. That is what
 * D14 means by "unforked runtime integration" — there is no patched copy of the editor here, only its
 * published reconciliation.
 *
 * ## Why there is no echo
 *
 * `updateScene` makes Excalidraw fire `onChange`, which is this module's own input. The loop is closed
 * by {@link stamps}: it holds, per element, the version *currently in the document*, refreshed from
 * the document itself immediately before every `updateScene`. An element that arrived from a peer is
 * therefore already "stored" and is not written back, while an element that reconciliation kept
 * because it was ours and newer is *not* in the document under that version — so it is written, which
 * is precisely the case where the other peer needs to hear from us.
 */

/**
 * How long a burst of changes is collected before it is written.
 *
 * `onChange` fires on every pointer move, so a single dragged rectangle is a hundred versions of
 * itself. Writing each one costs an op in everybody's history for a position that was on screen for
 * 16 ms. A fifth of a second is under the threshold where a collaborator's cursor and the shape it is
 * pulling look attached to each other, and it turns that hundred into five.
 */
const WRITE_INTERVAL_MS = 200;

export interface SceneBinding {
    /** Writes anything collected but not yet stored. Called on pointer-up and on teardown. */
    flush(): void;
    /**
     * What the other people here are drawing at this moment (`presence.ts`), put on the canvas.
     *
     * These elements are **borrowed**: they are in the scene so they can be seen, and they are not in
     * the document and must never be written to it. Their author writes the finished one, once.
     */
    showPeerDrawings(elements: readonly StoredElement[]): void;
    destroy(): void;
}

export interface BindingDeps {
    handle: DocumentHandle;
    api: ExcalidrawImperativeAPI;
    files: SceneFiles;
    log: PluginLogger;
    /**
     * Whether this person may write. Asked each time rather than passed once: a permission can change
     * under an open pane, and the editor is put into view mode at the same moment.
     */
    editable(): boolean;
    /**
     * The element being drawn here right now, or nothing once the gesture ends.
     *
     * The one thing the document deliberately does not carry while it is happening — see
     * {@link writeElements} — handed to whoever wants to relay it. `DrawingView` gives it to
     * `presence.ts`, and it goes out on the channel that is allowed to carry a value that grows.
     */
    onDrawing?: (element: StoredElement | undefined) => void;
}

/**
 * Binds the editor's scene to the drawing's document: local changes written at most every
 * {@link WRITE_INTERVAL_MS} and always at a gesture's end, remote ones reconciled in, and the peers'
 * unfinished strokes shown without ever being written.
 */
export function bindScene({ handle, api, files, log, editable, onDrawing }: BindingDeps): SceneBinding {
    const doc = handle.doc;
    /** Element id → the version of it that is in the document. See the note on echoes above. */
    const stamps = readStamps(doc);
    /**
     * Somebody else's unfinished stroke, by element id — on the canvas, never in the document.
     *
     * Two rules follow and both are enforced below: it is skipped by every write, and it is dropped
     * from the scene when its author stops publishing it *unless* the real one has landed in the
     * document by then, which is the ordinary way a stroke ends.
     */
    const borrowed = new Map<string, StoredElement>();
    const state: BindingState = {
        doc,
        api,
        stamps,
        borrowed,
        files,
        log,
        pending: undefined,
        timer: undefined,
        wroteAt: 0,
        disposed: false
    };

    /**
     * A change in the editor. `elements` is the whole scene including tombstones, which is what makes
     * the diff in {@link writeElements} the only thing standing between a pointer move and a write.
     */
    const stopChange = api.onChange((elements, appState, sceneFiles) => {
        if (!editable()) {
            return;
        }
        state.pending = { elements: elements as readonly StoredElement[], appState, files: sceneFiles };
        // Every pointer move, and deliberately not throttled here: the presence binding has its own
        // interval, and it is the one that knows what the channel costs.
        onDrawing?.((appState.newElement as StoredElement | null) ?? undefined);
        schedule(state);
    });

    // A finished stroke is the moment the other peer is waiting for; the throttle is for the middle
    // of a drag, not for its end.
    const stopPointerUp = api.onPointerUp(() => {
        if (editable()) {
            commit(state, true);
        }
    });

    /**
     * Somebody else's work arriving.
     *
     * Anything of ours that is collected but unwritten goes in first, so that `stamps` — read from the
     * document a line later — is the truth about both peers rather than only about the remote one.
     */
    const stopRemote = handle.onRemoteUpdate(() => {
        if (state.disposed) {
            return;
        }
        // `true`: a peer's edit is about to be reconciled against what the document holds, and an
        // in-flight stroke that is not in it would be reconciled away.
        commit(state, true);
        applyRemote(state);
    });

    return {
        flush: () => commit(state, true),
        showPeerDrawings: (elements) => showPeerDrawings(state, elements),
        destroy() {
            // The last strokes before a pane closes are still the user's work.
            commit(state, true);
            state.disposed = true;
            clearTimeout(state.timer);
            stopChange();
            stopPointerUp();
            stopRemote();
        }
    };
}

/** A burst of editor changes collected but not yet written. */
interface PendingScene {
    elements: readonly StoredElement[];
    appState: AppState;
    files: BinaryFiles;
}

/** {@link SceneParts} plus the write throttle's state, owned by one {@link bindScene}. */
interface BindingState extends SceneParts {
    pending: PendingScene | undefined;
    timer: ReturnType<typeof setTimeout> | undefined;
    wroteAt: number;
    disposed: boolean;
}

/**
 * Writes the collected burst, if any and the binding is live, and clears the timer.
 *
 * `finished` writes the element the pointer is still on; anything else leaves it out.
 *
 * The middle of a gesture skips it because a stroke that is still growing costs the whole array
 * every time it is written — see {@link writeElements}. Pointer-up, teardown and a peer's arrival
 * all pass `true`, because at each of those the alternative is losing the stroke rather than
 * writing it twice.
 */
function commit(state: BindingState, finished = false): void {
    state.timer = undefined;
    const snapshot = state.pending;
    state.pending = undefined;
    if (!snapshot || state.disposed) {
        return;
    }
    const { doc, stamps, borrowed, files } = state;
    state.wroteAt = Date.now();
    // Everything that is on the canvas and has no business in the document: this peer's own
    // growing element, and every peer's.
    const skip = new Set(borrowed.keys());
    const unfinished = finished ? undefined : snapshot.appState.newElement?.id;
    if (unfinished) {
        skip.add(unfinished);
    }
    const written = writeElements(doc, snapshot.elements, stamps, skip);
    writeBackground(doc, snapshot.appState.viewBackgroundColor);
    // One commit per burst rather than one per element: the platform ships a commit, and a
    // dragged shape would otherwise be a frame's worth of ops in as many messages.
    doc.commit();
    if (written > 0) {
        files.absorb(snapshot.files);
    }
}

/** Writes now if the interval has passed since the last write, or once it has. */
function schedule(state: BindingState): void {
    if (state.timer !== undefined || state.disposed) {
        return;
    }
    const since = Date.now() - state.wroteAt;
    if (since >= WRITE_INTERVAL_MS) {
        commit(state);
        return;
    }
    state.timer = setTimeout(() => commit(state), WRITE_INTERVAL_MS - since);
}

/** What the scene's write and read halves share once {@link bindScene} has set them up. */
interface SceneParts {
    doc: DocumentHandle["doc"];
    api: ExcalidrawImperativeAPI;
    /** Element id → the version of it that is in the document. */
    stamps: Map<string, string>;
    /** Somebody else's unfinished stroke, by element id — on the canvas, never in the document. */
    borrowed: Map<string, StoredElement>;
    files: SceneFiles;
    log: PluginLogger;
}

/**
 * A peer's edit, reconciled into the scene: the document's elements over the editor's, the stamps
 * re-read, the background taken, and the pictures it added loaded. Not a step in this undo history.
 */
function applyRemote({ doc, api, stamps, files, log }: SceneParts): void {
    const remote = readElements(doc);
    const local = api.getSceneElementsIncludingDeleted();
    const reconciled = reconcileElements(
        local,
        remote as unknown as readonly RemoteExcalidrawElement[],
        api.getAppState()
    );

    stamps.clear();
    for (const [id, version] of readStamps(doc)) {
        stamps.set(id, version);
    }

    const background = readBackground(doc);
    const appState = background ? { viewBackgroundColor: background } : undefined;
    api.updateScene({
        elements: reconciled as readonly OrderedExcalidrawElement[],
        ...(appState ? { appState } : {}),
        // Somebody else's edit is not a step in *my* undo history. Without this, undo walks back
        // through changes the person pressing it never made.
        captureUpdate: CaptureUpdateAction.NEVER
    });

    void files.hydrate().catch((error: unknown) => {
        log.warn("could not load the pictures a peer added", { error: String(error) });
    });
}

/**
 * Puts the peers' unfinished strokes on the canvas, and takes away the ones that have stopped.
 *
 * Through `reconcileElements` rather than by splicing the array, for the reason the header gives:
 * it is the thing that knows an element the person here is currently dragging must not be replaced
 * under their hands, however new the arriving version is.
 *
 * **Taking one away is the dangerous half**, and it is why a drop goes back to the document. The
 * scene is the only copy the editor has: an element removed from it is not re-delivered, because
 * the CRDT sends changes and this one has not changed. So dropping a borrowed id on the strength
 * of the presence frame alone hid a stroke that had *already been written* whenever the peer's
 * two announcements — "here is the finished element" and "I am no longer drawing" — arrived in
 * that order, and it stayed hidden until the pane was reloaded. Measured: 3610 pixels after a
 * reload against 3272 before it, on a canvas nothing had touched in between.
 *
 * Reconciling against the document instead makes the question the right one. What is dropped is
 * whatever the document does not have, whichever frame came first, and an element that turns out
 * to be real comes straight back with it. The read is only done when something is actually being
 * dropped — once at the end of a stroke, rather than on every pointer move of every peer.
 */
function showPeerDrawings(state: BindingState, elements: readonly StoredElement[]): void {
    if (state.disposed) {
        return;
    }
    showBorrowed(state, elements);
}

/** {@link SceneBinding.showPeerDrawings} once the binding is known to be live: see the comment there. */
function showBorrowed({ doc, api, stamps, borrowed }: SceneParts, elements: readonly StoredElement[]): void {
    const arriving = new Map<string, StoredElement>();
    for (const element of elements) {
        if (!stamps.has(element.id)) {
            // `locked`, because it is somebody else's hand: a half-drawn stroke that could be
            // selected and dragged here is one this peer would then own and write.
            arriving.set(element.id, { ...element, locked: true });
        }
    }
    const dropped = [...borrowed.keys()].filter((id) => !arriving.has(id));
    if (arriving.size === 0 && dropped.length === 0 && borrowed.size === 0) {
        return;
    }
    borrowed.clear();
    for (const [id, element] of arriving) {
        borrowed.set(id, element);
    }

    const local = api.getSceneElementsIncludingDeleted().filter((element) => !dropped.includes(element.id));
    const restored = dropped.length > 0 ? readElements(doc) : [];
    const reconciled = reconcileElements(
        local,
        [...restored, ...arriving.values()] as unknown as readonly RemoteExcalidrawElement[],
        api.getAppState()
    );
    api.updateScene({
        elements: reconciled as readonly OrderedExcalidrawElement[],
        // Somebody else's stroke is not a step in this person's undo history — and this one is not
        // even a step in *theirs* yet.
        captureUpdate: CaptureUpdateAction.NEVER
    });
}
