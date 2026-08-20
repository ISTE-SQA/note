import { DOCUMENT_CONTENT, type PresenceHandle } from "@note/plugin-api";
import { EphemeralStore, type LoroDoc, type LoroText } from "loro-crdt";
import { watch } from "vue";

/**
 * The seam between `loro-codemirror`'s presence plugin and the platform's `presence` channel.
 *
 * `loro-codemirror` wants an `EphemeralStore` and assumes something else is moving its bytes between
 * peers. The platform has moved ephemeral state since Milestone 1 and has had no consumer for it
 * until now (§4: relayed, never persisted, opaque to the server). This function is the whole of the
 * connection: local ephemeral updates go out as one opaque field, remote ones are applied verbatim.
 */

/**
 * The document's text container. Everything — client, server, export — agrees on this one name.
 *
 * Re-exported from `@note/plugin-api` rather than spelled again: a plugin that stores prose without
 * an editor in sight needs the same name (`prose.ts`), and two constants that must be equal are one
 * constant with a second chance to be wrong.
 */
export const CONTENT = DOCUMENT_CONTENT;

export function documentText(doc: LoroDoc): LoroText {
    return doc.getText(CONTENT);
}

/** The key our ephemeral bytes travel under inside the presence channel's opaque state object. */
const EPHEMERAL_FIELD = "cm";

export function bridgePresence(handle: PresenceHandle, store: EphemeralStore): () => void {
    const stopLocal = store.subscribeLocalUpdates((bytes) => {
        handle.publish({ [EPHEMERAL_FIELD]: encode(bytes) });
    });

    // Applying a peer's whole state on every change is what `EphemeralStore` is designed for — it is
    // last-write-wins per key with a timeout, so there is no accumulation to worry about and a peer
    // that vanishes ages out on its own.
    const stopPeers = watch(
        handle.peers,
        (peers) => {
            for (const peer of peers) {
                const payload = peer.state[EPHEMERAL_FIELD];
                if (typeof payload === "string") {
                    try {
                        store.apply(decode(payload));
                    } catch {
                        // A malformed frame from one peer must not take the editor down. There is
                        // nothing to recover: the next cursor move from that peer replaces it.
                    }
                }
            }
        },
        { deep: true }
    );

    return () => {
        stopLocal();
        stopPeers();
    };
}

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

export function createEphemeralStore(timeoutMs = 30_000): EphemeralStore {
    return new EphemeralStore(timeoutMs);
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
