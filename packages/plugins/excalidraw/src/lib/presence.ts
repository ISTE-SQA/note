import type { StoredElement } from "./scene.js";
import type { Collaborator, ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import type { SocketId } from "@excalidraw/excalidraw/types";
import type { DocumentHandle } from "@note/plugin-api";
import { watch } from "vue";

/**
 * Who else is on this canvas, and where their pointer is (§7.4).
 *
 * The transport is the platform's presence channel — the same one the document editor's cursors ride
 * on — rather than Excalidraw's collaboration server, which does not exist here: this product has one
 * socket per tab and one authority on who may see a container, and a second connection to a second
 * service would have neither. What Excalidraw supplies is the drawing of it: hand `updateScene` a map
 * of collaborators and it renders the cursors, the names and the selection outlines itself.
 *
 * Presence is *not* in the CRDT. It is where the pointer is this second, it is worthless a second
 * later, and putting it in the document would write history for a mouse.
 */

/**
 * How often a pointer position is published.
 *
 * Pointer moves arrive at the display's refresh rate. A remote cursor updated 12 times a second reads
 * as smooth — the receiving end interpolates nothing, but the eye does — and it is a twentieth of the
 * messages.
 */
const POINTER_INTERVAL_MS = 80;

/**
 * How large a growing element may get before it stops being published each frame.
 *
 * The whole element travels every time — a presence state is last-write-wins and a peer who arrives
 * mid-stroke has to be able to draw it from one frame — so a freehand stroke costs its own length
 * again on every frame it is sent. **None of it is persisted**, which is the whole reason this is
 * allowed to exist at all (§4, and see `scene.ts` on why the document does not carry it), but a
 * twenty-second scribble is still somebody's uplink.
 *
 * Past the cap the stroke simply stops updating on the other screens and lands whole when it is
 * finished, which is exactly the behaviour this replaces — so the failure mode of the limit is the
 * thing that was there before it, for the one stroke in a thousand that reaches it.
 */
const MAX_DRAWING_BYTES = 32_768;

/** What this peer publishes about itself. Opaque to the platform, which only relays it. */
export interface DrawingPresence {
    pointer?: { x: number; y: number; tool: "pointer" | "laser" };
    button?: "up" | "down";
    selected?: string[];
    /**
     * The element this peer is drawing **right now**, before it exists in the document.
     *
     * A stroke is kept out of the CRDT while it grows because writing a growing array once a frame is
     * quadratic in the log (ADR 0110, `scene.ts`) — but that is a fact about storage, and a colleague
     * watching a blank canvas until somebody lets go of the mouse is a fact about the product. This is
     * the same picture on the channel that was built for "where the pointer is this second": relayed,
     * never stored, gone when the socket closes.
     */
    drawing?: StoredElement;
}

/**
 * This window's side of a drawing's presence: what it publishes about its own pointer, selection and
 * unfinished stroke.
 */
export interface PresenceBinding {
    pointer(pointer: { x: number; y: number; tool: "pointer" | "laser" }, button: "up" | "down"): void;
    selection(ids: readonly string[]): void;
    /** The element being drawn here, or nothing once the gesture is over. */
    drawing(element: StoredElement | undefined): void;
    destroy(): void;
}

/** One other window on this drawing, as the platform's presence reports it. */
type Peer = DocumentHandle["presence"]["peers"]["value"][number];

/** The peers as Excalidraw's collaborators: a cursor, a colour and a selection each. */
function collaboratorsOf(peers: readonly Peer[]): Map<SocketId, Collaborator> {
    const collaborators = new Map<SocketId, Collaborator>();
    for (const peer of peers) {
        // Another tab of *mine* is another person as far as a canvas is concerned: it has its
        // own pointer and its own selection, and hiding it would make a cursor that follows
        // nobody. The name is the same, which is the honest picture of what is happening.
        const presence = peer.state as DrawingPresence;
        collaborators.set(peer.clientId as SocketId, {
            id: peer.clientId,
            socketId: peer.clientId as SocketId,
            username: peer.displayName,
            isCurrentUser: false,
            color: colourFor(peer.userId || peer.clientId),
            ...(presence.pointer ? { pointer: presence.pointer } : {}),
            ...(presence.button ? { button: presence.button } : {}),
            ...(presence.selected
                ? { selectedElementIds: Object.fromEntries(presence.selected.map((id) => [id, true])) }
                : {})
        });
    }
    return collaborators;
}

/** What the peers are drawing at this moment — the elements they announced, those with an id. */
function drawingsOf(peers: readonly Peer[]): StoredElement[] {
    return peers
        .map((peer) => (peer.state as DrawingPresence).drawing)
        .filter((element): element is StoredElement => Boolean(element?.id));
}

/** One {@link bindPresence}'s publishing side: what it has collected and when it last sent. */
interface PresenceState {
    handle: DocumentHandle;
    state: DrawingPresence;
    timer: ReturnType<typeof setTimeout> | undefined;
    sentAt: number;
    disposed: boolean;
}

/** Publishes the state collected so far, unless the binding is gone. */
function send(self: PresenceState): void {
    self.timer = undefined;
    if (self.disposed) {
        return;
    }
    self.sentAt = Date.now();
    self.handle.presence.publish({ ...self.state });
}

/** Publishes now if the interval has passed since the last frame, or once it has. */
function schedule(self: PresenceState): void {
    if (self.timer !== undefined || self.disposed) {
        return;
    }
    const since = Date.now() - self.sentAt;
    if (since >= POINTER_INTERVAL_MS) {
        send(self);
        return;
    }
    self.timer = setTimeout(() => send(self), POINTER_INTERVAL_MS - since);
}

/** {@link PresenceBinding.drawing}: the element collected for the next frame, or its end; too large is ignored. */
function collectDrawing(self: PresenceState, element: StoredElement | undefined): void {
    if (!element) {
        if (!self.state.drawing) {
            return;
        }
        self.state = { ...self.state, drawing: undefined };
        /**
         * Scheduled like everything else, and **deliberately not sent at once**.
         *
         * The two things that end a stroke race: this frame, and the write to the document
         * that `binding.ts` makes on pointer-up. Sent immediately this one wins — it leaves
         * the same socket first, while the document update waits out its own debounce — and
         * the watcher then takes the borrowed stroke off the canvas a few milliseconds before
         * the real one arrives to replace it. A blink at the end of every stroke is a worse
         * artefact than the one it avoids, and the throttle is enough to settle the order.
         */
        schedule(self);
        return;
    }
    // Measured rather than counted, because "how big is this" is the question and the answer
    // differs by an order of magnitude between a freehand stroke and a rectangle.
    if (JSON.stringify(element).length > MAX_DRAWING_BYTES) {
        return;
    }
    self.state = { ...self.state, drawing: element };
    schedule(self);
}

/**
 * @param onDrawings what the other people here are drawing at this moment, whenever it changes.
 *                   `binding.ts` puts them in the scene; they are never written to the document.
 */
export function bindPresence(
    handle: DocumentHandle,
    api: ExcalidrawImperativeAPI,
    onDrawings?: (elements: readonly StoredElement[]) => void
): PresenceBinding {
    const self: PresenceState = { handle, state: {}, timer: undefined, sentAt: 0, disposed: false };

    const stopPeers = watch(
        handle.presence.peers,
        (peers) => {
            api.updateScene({ collaborators: collaboratorsOf(peers) });
            onDrawings?.(drawingsOf(peers));
        },
        { immediate: true, deep: true }
    );

    // Say hello immediately: a peer who joins and then keeps still would otherwise be invisible until
    // they moved the mouse, and "is anyone else here" is the first question a shared canvas asks.
    handle.presence.publish({});

    return {
        pointer(pointer, button) {
            self.state = { ...self.state, pointer, button };
            schedule(self);
        },
        selection(ids) {
            const selected = [...ids].sort();
            if (selected.join(",") === (self.state.selected ?? []).join(",")) {
                return;
            }
            self.state = { ...self.state, selected };
            schedule(self);
        },
        drawing(element) {
            collectDrawing(self, element);
        },
        destroy() {
            self.disposed = true;
            clearTimeout(self.timer);
            stopPeers();
        }
    };
}

/**
 * A stable colour per person, as a hue drawn from their id.
 *
 * Deterministic rather than assigned, because there is nobody to assign it: every tab computes the
 * same colour for the same person without a round trip, and a peer who reconnects keeps theirs. The
 * saturation and lightness are fixed so that every cursor in the room is legible on both themes and
 * none of them is the product's own accent colour.
 */
export function colourFor(id: string): { background: string; stroke: string } {
    let hash = 0;
    for (let index = 0; index < id.length; index += 1) {
        hash = (hash * 31 + id.charCodeAt(index)) % 360;
    }
    return { background: `hsl(${hash} 70% 62%)`, stroke: `hsl(${hash} 70% 34%)` };
}
