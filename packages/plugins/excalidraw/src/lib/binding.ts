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
}

export function bindScene({ handle, api, files, log, editable }: BindingDeps): SceneBinding {
    const doc = handle.doc;
    /** Element id → the version of it that is in the document. See the note on echoes above. */
    const stamps = readStamps(doc);

    let pending: { elements: readonly StoredElement[]; appState: AppState; files: BinaryFiles } | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wroteAt = 0;
    let disposed = false;

    /**
     * `finished` writes the element the pointer is still on; anything else leaves it out.
     *
     * The middle of a gesture skips it because a stroke that is still growing costs the whole array
     * every time it is written — see {@link writeElements}. Pointer-up, teardown and a peer's arrival
     * all pass `true`, because at each of those the alternative is losing the stroke rather than
     * writing it twice.
     */
    function commit(finished = false): void {
        timer = undefined;
        const snapshot = pending;
        pending = undefined;
        if (!snapshot || disposed) {
            return;
        }
        wroteAt = Date.now();
        const unfinished = finished ? undefined : (snapshot.appState.newElement?.id ?? undefined);
        const written = writeElements(doc, snapshot.elements, stamps, unfinished);
        writeBackground(doc, snapshot.appState.viewBackgroundColor);
        // One commit per burst rather than one per element: the platform ships a commit, and a
        // dragged shape would otherwise be a frame's worth of ops in as many messages.
        doc.commit();
        if (written > 0) {
            files.absorb(snapshot.files);
        }
    }

    function schedule(): void {
        if (timer !== undefined || disposed) {
            return;
        }
        const since = Date.now() - wroteAt;
        if (since >= WRITE_INTERVAL_MS) {
            commit();
            return;
        }
        timer = setTimeout(commit, WRITE_INTERVAL_MS - since);
    }

    /**
     * A change in the editor. `elements` is the whole scene including tombstones, which is what makes
     * the diff in {@link writeElements} the only thing standing between a pointer move and a write.
     */
    const stopChange = api.onChange((elements, appState, sceneFiles) => {
        if (!editable()) {
            return;
        }
        pending = { elements: elements as readonly StoredElement[], appState, files: sceneFiles };
        schedule();
    });

    // A finished stroke is the moment the other peer is waiting for; the throttle is for the middle
    // of a drag, not for its end.
    const stopPointerUp = api.onPointerUp(() => {
        if (editable()) {
            commit(true);
        }
    });

    /**
     * Somebody else's work arriving.
     *
     * Anything of ours that is collected but unwritten goes in first, so that `stamps` — read from the
     * document a line later — is the truth about both peers rather than only about the remote one.
     */
    const stopRemote = handle.onRemoteUpdate(() => {
        if (disposed) {
            return;
        }
        // `true`: a peer's edit is about to be reconciled against what the document holds, and an
        // in-flight stroke that is not in it would be reconciled away.
        commit(true);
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
    });

    return {
        flush: () => commit(true),
        destroy() {
            // The last strokes before a pane closes are still the user's work.
            commit(true);
            disposed = true;
            clearTimeout(timer);
            stopChange();
            stopPointerUp();
            stopRemote();
        }
    };
}
