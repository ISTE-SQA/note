import type { RawData } from "ws";
import type { DocKind } from "@note/protocol";

/**
 * The two small facts about frames that both sides of the gateway share: the key a document is
 * watched under, and the bytes of a frame however `ws` delivered them. Their own module so the window
 * side and the server side read frames the same way without either importing the other.
 */

/** The key a document is watched under, on either side of the gateway: `containerId|kind`. */
export const docKey = (containerId: string, kind: DocKind): string => `${containerId}|${kind}`;

/** A frame's bytes as one `Buffer`, whether `ws` handed over a buffer, a list of them or an `ArrayBuffer`. */
export function toBuffer(data: RawData): Buffer {
    if (Buffer.isBuffer(data)) {
        return data;
    }
    return Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
}
