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

/** What this peer publishes about itself. Opaque to the platform, which only relays it. */
export interface DrawingPresence {
    pointer?: { x: number; y: number; tool: "pointer" | "laser" };
    button?: "up" | "down";
    selected?: string[];
}

export interface PresenceBinding {
    pointer(pointer: { x: number; y: number; tool: "pointer" | "laser" }, button: "up" | "down"): void;
    selection(ids: readonly string[]): void;
    destroy(): void;
}

export function bindPresence(handle: DocumentHandle, api: ExcalidrawImperativeAPI): PresenceBinding {
    let state: DrawingPresence = {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    let sentAt = 0;
    let disposed = false;

    function send(): void {
        timer = undefined;
        if (disposed) {
            return;
        }
        sentAt = Date.now();
        handle.presence.publish({ ...state });
    }

    function schedule(): void {
        if (timer !== undefined || disposed) {
            return;
        }
        const since = Date.now() - sentAt;
        if (since >= POINTER_INTERVAL_MS) {
            send();
            return;
        }
        timer = setTimeout(send, POINTER_INTERVAL_MS - since);
    }

    const stopPeers = watch(
        handle.presence.peers,
        (peers) => {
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
            api.updateScene({ collaborators });
        },
        { immediate: true, deep: true }
    );

    // Say hello immediately: a peer who joins and then keeps still would otherwise be invisible until
    // they moved the mouse, and "is anyone else here" is the first question a shared canvas asks.
    handle.presence.publish({});

    return {
        pointer(pointer, button) {
            state = { ...state, pointer, button };
            schedule();
        },
        selection(ids) {
            const selected = [...ids].sort();
            if (selected.join(",") === (state.selected ?? []).join(",")) {
                return;
            }
            state = { ...state, selected };
            schedule();
        },
        destroy() {
            disposed = true;
            clearTimeout(timer);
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
