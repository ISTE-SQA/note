import { Cursor, type LoroDoc, type LoroText } from "loro-crdt";
import { EditorSelection, StateEffect, StateField, type Extension } from "@codemirror/state";
import {
    Direction,
    RectangleMarker,
    ViewPlugin,
    layer,
    type EditorView,
    type LayerMarker,
    type PluginValue,
    type ViewUpdate
} from "@codemirror/view";
import type { PresenceHandle, PresencePeer } from "@note/plugin-api";
import { watch } from "vue";

/**
 * Other people's carets, over the platform's `presence` channel (§4).
 *
 * ### Why this is ours rather than `loro-codemirror`'s
 *
 * `LoroEphemeralPlugin` was what drew these, and it got two things wrong that only show up between
 * two machines — which is the only place a remote caret exists at all.
 *
 * **It carried the name itself, once.** The plugin writes `<peer>-cm-user` into an `EphemeralStore`
 * the first time you move the caret and never again, and the bridge shipped each store update as it
 * happened. The presence channel is last-write-wins **per peer** and retains one state each (ADR
 * 0075), so what a late joiner is handed is the *last* frame that peer sent — a caret move, with no
 * name in it — and every colleague who was already typing when you opened the document was labelled
 * `"unknown"`, which is `loro-codemirror`'s fallback for a caret whose user it never received.
 *
 * There is nothing to carry: the platform already says who each peer is. `PresencePeer` arrives with
 * `userId` and `displayName` filled in **by the server**, from the session behind the socket, so the
 * label cannot be missing, cannot be stale, and cannot be forged by a peer. The drawing plugin was
 * the only thing in the repo that thought otherwise — `excalidraw/lib/presence.ts` has read
 * `peer.displayName` since it was written.
 *
 * **It froze the position at the moment the frame arrived.** A `Cursor` is anchored to a character,
 * so it means the right thing whenever it is resolved; the plugin resolved it once, on arrival, and
 * kept the offset. Presence and content are two channels and the content one is *debounced*
 * (`lib/document.ts`: 5 ms for an update, a 50 ms leading-edge throttle for presence), so the first
 * keystroke of a burst reliably sends the caret **before** the character it is sitting after. The
 * peer resolved it against a document one character short, drew the caret one place to the left, and
 * left it there until the next thing that person typed. That is "the cursor is one place before",
 * and it is why it looked like a race that only plain typing could provoke.
 *
 * So positions are resolved **in `markers()`**, against the document as it stands at the moment it is
 * drawn. The layer already redraws on `docChanged`, so the caret lands in the right place on the very
 * frame the missing character arrives, with nothing to reconcile.
 *
 * ### What travels
 *
 * One key in the presence state, holding this peer's whole caret — anchor, and head when there is a
 * selection — as base64 `Cursor`s. **Whole**, every time, because a retained state is what a peer who
 * arrives later is given: a delta is worthless to somebody who never saw the frames before it.
 */

/** The presence state key. Opaque to the platform, which relays the object and reads none of it. */
const CARET_FIELD = "caret";

/** One peer's caret, as it travels. */
interface CaretState {
    anchor: string;
    /** Absent for a plain caret; present, and different, for a selection. */
    head?: string;
}

/** One peer's caret, as this editor holds it: still cursors, resolved only when something is drawn. */
interface RemoteCaret {
    clientId: string;
    name: string;
    colorClass: string;
    anchor: Cursor;
    head: Cursor | undefined;
}

const caretsEffect = StateEffect.define<RemoteCaret[]>();

const caretsField = StateField.define<RemoteCaret[]>({
    create: () => [],
    update(carets, transaction) {
        for (const effect of transaction.effects) {
            if (effect.is(caretsEffect)) {
                return effect.value;
            }
        }
        return carets;
    }
});

/**
 * A colour class per user, stable across sessions and machines.
 *
 * Derived from the user id rather than assigned in arrival order, so the same colleague is the same
 * colour in every document and in every tab — which is the only reason cursor colours are useful.
 */
export function peerColorClass(userId: string): string {
    let hash = 0;
    for (let index = 0; index < userId.length; index += 1) {
        hash = (hash * 31 + userId.charCodeAt(index)) | 0;
    }
    return `cm-note-peer-${(Math.abs(hash) % 8) + 1}`;
}

/**
 * Where a peer's caret is **now**.
 *
 * `undefined` where the document cannot place it: a cursor anchored to a character this peer has not
 * received yet resolves to nothing rather than to a guess, and the next event that changes the
 * document brings the layer back through here with the character in hand.
 */
function positionOf(doc: LoroDoc, cursor: Cursor): number | undefined {
    try {
        return doc.getCursorPos(cursor)?.offset;
    } catch {
        // A cursor from a peer whose operations have not arrived. Not an error, and not drawable.
        return undefined;
    }
}

/**
 * The caret's rectangle, in the coordinate space `layer` draws in.
 *
 * The arithmetic is `loro-codemirror`'s, kept because it is the layer's contract rather than a
 * choice: markers are positioned against the scroller's unscrolled origin, so both scroll offsets
 * come back out of the viewport-relative rectangle `coordsAtPos` answers with.
 */
function caretMarker(view: EditorView, position: number, caret: RemoteCaret): LayerMarker[] {
    const at = Math.max(0, Math.min(view.state.doc.length, position));
    const coords = view.coordsAtPos(at, 1);
    if (!coords) {
        return [];
    }
    const rect = view.scrollDOM.getBoundingClientRect();
    const edge = view.textDirection === Direction.LTR ? rect.left : rect.right - view.scrollDOM.clientWidth;
    const baseLeft = edge - view.scrollDOM.scrollLeft;
    const baseTop = rect.top - view.scrollDOM.scrollTop;
    return [
        new CaretMarker(
            coords.left - baseLeft,
            coords.top - baseTop,
            coords.bottom - coords.top,
            roomAbove(view, rect, coords.top),
            caret.name,
            caret.colorClass
        )
    ];
}

/**
 * How far the name on this caret may be lifted before it is cut off.
 *
 * **`.cm-scroller` is the only thing that clips it**, and in a composer that is a hard edge a few
 * pixels above the first line: measured in a chat room's box, ten pixels of room for a label
 * fourteen tall, so the top of somebody's name was sliced off by the border. Above that there is
 * nothing clipping until the pane — but the label cannot escape the scroller, because the only
 * position that ignores an overflow ancestor is `fixed`, and a fixed label would stand still while
 * the editor scrolled under it. A layer is re-measured when the *viewport* changes, not on every
 * scroll, so it would be visibly wrong for whole gestures at a time. Being drawn a little lower is a
 * much smaller price than being drawn in the wrong place.
 *
 * So the lift is capped at what there is, and `style.css` takes the smaller of this and the height it
 * wants. A tall editor is unaffected; a one-line box gets the name flush with its top edge instead of
 * through it.
 */
function roomAbove(view: EditorView, scroller: DOMRect, caretTop: number): number {
    // `clientTop` is the scroller's own border, which clips as surely as the padding box does.
    return Math.max(0, caretTop - (scroller.top + view.scrollDOM.clientTop));
}

/** The caret itself: a two-pixel bar, with the person's name on it (`style.css` draws both). */
class CaretMarker implements LayerMarker {
    constructor(
        private readonly left: number,
        private readonly top: number,
        private readonly height: number,
        private readonly room: number,
        private readonly name: string,
        private readonly colorClass: string
    ) {}

    eq(other: CaretMarker): boolean {
        return (
            this.left === other.left &&
            this.top === other.top &&
            this.height === other.height &&
            this.room === other.room &&
            this.name === other.name &&
            this.colorClass === other.colorClass
        );
    }

    draw(): HTMLElement {
        const element = document.createElement("div");
        this.adjust(element);
        return element;
    }

    update(element: HTMLElement): boolean {
        this.adjust(element);
        return true;
    }

    private adjust(element: HTMLElement): void {
        element.style.left = `${this.left}px`;
        element.style.top = `${this.top}px`;
        element.style.height = `${this.height}px`;
        element.className = `loro-cursor ${this.colorClass}`;
        // `JSON.stringify` rather than a template: `content` takes a CSS string, and a name with an
        // apostrophe or a quote in it would otherwise be a syntax error that drops the label.
        element.style.setProperty("--name", JSON.stringify(this.name));
        element.style.setProperty("--name-room", `${Math.round(this.room)}px`);
    }
}

/** Whether anything that could have moved a remote caret has happened. */
function redraws(update: ViewUpdate): boolean {
    return (
        update.docChanged ||
        update.viewportChanged ||
        update.geometryChanged ||
        update.transactions.some((transaction) => transaction.effects.some((effect) => effect.is(caretsEffect)))
    );
}

function cursorLayer(doc: LoroDoc): Extension {
    return layer({
        above: true,
        class: "loro-cursor-layer",
        update: redraws,
        markers: (view) =>
            view.state.field(caretsField).flatMap((caret) => {
                const at = positionOf(doc, caret.anchor);
                return at === undefined ? [] : caretMarker(view, at, caret);
            })
    });
}

function selectionLayer(doc: LoroDoc): Extension {
    return layer({
        above: false,
        class: "loro-selection-layer",
        update: redraws,
        markers: (view) =>
            view.state.field(caretsField).flatMap((caret) => {
                if (!caret.head) {
                    return [];
                }
                const anchor = positionOf(doc, caret.anchor);
                const head = positionOf(doc, caret.head);
                if (anchor === undefined || head === undefined || anchor === head) {
                    return [];
                }
                const length = view.state.doc.length;
                const range = EditorSelection.range(Math.min(anchor, length), Math.min(head, length));
                return RectangleMarker.forRange(view, `loro-selection ${caret.colorClass}`, range);
            })
    });
}

/**
 * Both halves of the channel: what this editor publishes, and what it does with what comes back.
 *
 * The **focused** view publishes and the others stay quiet. One presence state belongs to one peer,
 * and a document can have several editors over it at once — a table is a `LoroText` per cell — so
 * without that they would take turns overwriting each other's caret with their own.
 */
class CaretBinding implements PluginValue {
    private readonly stopPeers: () => void;
    /** The last state sent, so that a redraw or a repeated selection is not a frame on the wire. */
    private sent = "";
    /**
     * The dispatch carrying the room's carets into the editor, waiting for the current update to end.
     *
     * A peer's frame arrives whenever it arrives — including inside this plugin's own construction,
     * because the first read of `peers` happens there — and `EditorView.dispatch` from inside an
     * update in progress is refused outright ("Calls to EditorView.update are not allowed while an
     * update is in progress"), which takes the whole view down with it. `loro-codemirror` deferred
     * every one of its dispatches for the same reason; so does this.
     */
    private pending: ReturnType<typeof setTimeout> | undefined;
    private disposed = false;

    constructor(
        private readonly view: EditorView,
        private readonly doc: LoroDoc,
        private readonly text: (doc: LoroDoc) => LoroText,
        private readonly presence: PresenceHandle
    ) {
        this.stopPeers = watch(this.presence.peers, (peers) => this.receive(peers), { deep: true, immediate: true });
    }

    update(update: ViewUpdate): void {
        if (!update.selectionSet && !update.docChanged && !update.focusChanged) {
            return;
        }
        this.publish();
    }

    destroy(): void {
        this.disposed = true;
        clearTimeout(this.pending);
        this.stopPeers();
        if (this.view.hasFocus) {
            this.presence.publish({});
        }
    }

    /**
     * This peer's caret, anchored in the text **after** the edit that moved it.
     *
     * The extension order is what makes that true: `loroCollab` writes the keystroke into the CRDT
     * and commits, and this plugin is installed after it, so the character the caret is sitting
     * behind is already in the document being asked for a cursor.
     */
    private publish(): void {
        if (!this.view.hasFocus) {
            // Blurred: no caret, rather than one left standing where somebody stopped typing.
            this.send({});
            return;
        }
        const text = this.text(this.doc);
        const selection = this.view.state.selection.main;
        const anchor = text.getCursor(selection.anchor);
        if (!anchor) {
            return;
        }
        const head = selection.head === selection.anchor ? undefined : text.getCursor(selection.head);
        this.send({
            [CARET_FIELD]: {
                anchor: encode(anchor.encode()),
                ...(head ? { head: encode(head.encode()) } : {})
            }
        });
    }

    private send(state: Record<string, unknown>): void {
        const encoded = JSON.stringify(state);
        if (encoded === this.sent) {
            return;
        }
        this.sent = encoded;
        this.presence.publish(state);
    }

    /**
     * The room, as the platform describes it.
     *
     * Rebuilt whole on every change rather than merged: `peers` **is** the list of who is here — a
     * peer who left is gone from it — so anything kept from the previous one would be a ghost.
     */
    private receive(peers: readonly PresencePeer[]): void {
        const carets: RemoteCaret[] = [];
        for (const peer of peers) {
            const state = peer.state[CARET_FIELD] as CaretState | undefined;
            if (!state || typeof state.anchor !== "string") {
                continue;
            }
            const anchor = decodeCursor(state.anchor);
            if (!anchor) {
                continue;
            }
            carets.push({
                clientId: peer.clientId,
                // The server's word for who this is. A peer with no name is drawn without a label
                // rather than as "unknown": an empty `content` is nothing, which is the honest
                // picture of not knowing, and it cannot be mistaken for somebody's name.
                name: peer.displayName,
                colorClass: peerColorClass(peer.userId || peer.clientId),
                anchor,
                head: typeof state.head === "string" ? decodeCursor(state.head) : undefined
            });
        }
        clearTimeout(this.pending);
        this.pending = setTimeout(() => {
            this.pending = undefined;
            if (!this.disposed) {
                this.view.dispatch({ effects: caretsEffect.of(carets) });
            }
        });
    }
}

/**
 * Remote carets for an editor bound to `doc`, over `presence`.
 *
 * Install **after** `loroCollab`: the caret is read out of the CRDT, and the CRDT has to have been
 * given the keystroke first.
 */
export function presenceCarets(doc: LoroDoc, text: (doc: LoroDoc) => LoroText, presence: PresenceHandle): Extension {
    return [
        caretsField,
        cursorLayer(doc),
        selectionLayer(doc),
        ViewPlugin.define((view) => new CaretBinding(view, doc, text, presence))
    ];
}

function decodeCursor(payload: string): Cursor | undefined {
    try {
        return Cursor.decode(decode(payload));
    } catch {
        // A malformed frame from one peer must not take the editor down, and there is nothing to
        // recover: the next thing that person does replaces it.
        return undefined;
    }
}

function encode(bytes: Uint8Array): string {
    let binary = "";
    for (const byte of bytes) {
        binary += String.fromCharCode(byte);
    }
    return btoa(binary);
}

function decode(payload: string): Uint8Array {
    const binary = atob(payload);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
}
