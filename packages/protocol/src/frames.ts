import { z } from "zod";
import { idSchema } from "./ids.js";
import { docKindSchema } from "./sync.js";

/**
 * Binary framing for the two things on this wire that are bytes rather than JSON: CRDT payloads, and
 * the contents of a file.
 *
 * A WebSocket message is either a JSON string (the control plane) or a binary frame in this format:
 *
 * ```
 *   byte 0        : frame version, currently 1
 *   bytes 1..2    : header length, big-endian uint16
 *   bytes 3..3+n  : UTF-8 JSON header
 *   the remainder : the raw CRDT payload
 * ```
 *
 * Base64 inside JSON would have been simpler and costs a third more bytes on every keystroke's worth
 * of traffic — for the one message type that is sent continuously during editing. Hence the header.
 */

export const binaryFrameVersion = 1;

export const binaryHeaderSchema = z.discriminatedUnion("type", [
    z.object({
        channel: z.literal("sync"),
        type: z.literal("update"),
        containerId: idSchema,
        kind: docKindSchema,
        /** Set by the server when relaying, so a client can ignore the echo of its own update. */
        origin: z.string().optional()
    }),
    z.object({
        channel: z.literal("sync"),
        type: z.literal("snapshot"),
        containerId: idSchema,
        kind: docKindSchema,
        /** Base64 version vector the snapshot represents. */
        version: z.string()
    }),
    /**
     * A piece of a file's bytes (ADR 0103), on its way to a machine that keeps an offline copy.
     *
     * Here for the same reason a CRDT update is: these are bytes, and base64 inside JSON would add a
     * third to the size of every image on the instance. The alternative was to leave them on HTTP,
     * which is what the walk did — and a copy whose containers arrived over the socket while their
     * files came down a separate ladder is a copy that is complete only if both ladders finished.
     *
     * **Chunked, because a file is not bounded by a frame.** The socket's `maxPayload` is 8 MiB and a
     * video is not; more to the point a frame sits in the send buffer ahead of everything behind it,
     * including the keystroke somebody is waiting on. So the bytes arrive in pieces, in order, and
     * `last` is what says the file is whole — a length would be a second thing to get wrong, and a
     * receiver that trusted one would write a truncated file the moment a connection dropped.
     *
     * `containerId` travels with it because a blob has no meaning without one: it is reached *through*
     * a container, the ACL is checked against that container, and the copy stores the bytes under the
     * URL that names both.
     */
    z.object({
        channel: z.literal("sync"),
        type: z.literal("blob"),
        blobId: idSchema,
        containerId: idSchema,
        /** What the platform would have served these bytes as, which is not always what was uploaded. */
        contentType: z.string(),
        /** True on the final piece, and only there. Nothing is written until it arrives. */
        last: z.boolean(),
        /**
         * What these bytes are, when the asker said it could take them as stored (`blobFetch.encodings`).
         *
         * `zstd`: the object in the bucket as it is — a zstd frame of the file, compressed once, by the
         * server's sweep, and not again by every machine that copies it. `identity`: the file itself,
         * and the server has already found it not worth compressing, so the copy need not try either.
         * Absent: the file itself and nobody has decided — which is also all an older server ever says,
         * so a receiver treats absence exactly as it always did and compresses for itself.
         */
        encoding: z.enum(["identity", "zstd"]).optional()
    })
]);

export type BinaryHeader = z.infer<typeof binaryHeaderSchema>;

/**
 * The `origin` the server puts on an update it wrote **itself** — and the one thing a browser reads
 * back out of it.
 *
 * It was `server:<instanceId>` and nothing more, for one reason: a browser must not mistake relayed
 * bytes for the echo of its own. That is still all a client needs to keep its version vectors honest.
 *
 * `assistantFor` is the second reason, and it exists for undo (ADR 0084). A window may take back a
 * write the assistant made into a document it has open, and it may take back **only** that: a mail
 * mirror filling a message, a wiki sync, a colleague's assistant working in the same document are all
 * somebody else's edits, and Ctrl-Z that reaches them is the one thing per-peer undo exists to
 * prevent. Neither of those can be told from the other by the bytes, so the writer says which it is.
 *
 * It names the person the assistant acted for rather than saying `assistant`, because "was this mine"
 * is the question the window actually asks. Nothing is disclosed by it that presence does not already
 * carry: the frame only reaches subscribers of the document, and a `state` frame names the userId of
 * everyone editing it.
 */
export function serverWriteOrigin(instanceId: string, assistantFor?: string): string {
    return assistantFor === undefined ? `server:${instanceId}` : `server:${instanceId}:assistant:${assistantFor}`;
}

/** The person an assistant's write was made for, or `undefined` for every other kind of update. */
export function assistantWriteFor(origin: string | undefined): string | undefined {
    if (origin === undefined || !origin.startsWith("server:")) {
        return undefined;
    }
    const marker = origin.indexOf(":assistant:");
    return marker === -1 ? undefined : origin.slice(marker + ":assistant:".length) || undefined;
}

/**
 * What an encoder passes in: `kind` is defaulted by the schema, so a caller that only ever means the
 * content document does not have to say so. The decoded header always carries it.
 */
export type BinaryHeaderInput = z.input<typeof binaryHeaderSchema>;

export interface BinaryFrame {
    header: BinaryHeader;
    payload: Uint8Array;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * A binary socket frame: a version byte, the header's length and JSON, then the payload. Throws when
 * the header would not fit its two-byte length.
 */
export function encodeBinaryFrame(header: BinaryHeaderInput, payload: Uint8Array): Uint8Array<ArrayBuffer> {
    const headerBytes = encoder.encode(JSON.stringify(header));
    if (headerBytes.length > 0xffff) {
        // Only reachable if a container id stops being a UUID; worth failing loudly rather than
        // silently truncating a frame that the other side would then misparse.
        throw new Error("Binary frame header exceeds 65535 bytes");
    }
    const frame = new Uint8Array(3 + headerBytes.length + payload.length);
    frame[0] = binaryFrameVersion;
    frame[1] = (headerBytes.length >> 8) & 0xff;
    frame[2] = headerBytes.length & 0xff;
    frame.set(headerBytes, 3);
    frame.set(payload, 3 + headerBytes.length);
    return frame;
}

/** Returns undefined for anything that is not a well-formed frame — never throws on bad input. */
export function decodeBinaryFrame(data: Uint8Array): BinaryFrame | undefined {
    if (data.length < 3 || data[0] !== binaryFrameVersion) {
        return undefined;
    }
    const headerLength = (data[1]! << 8) | data[2]!;
    if (data.length < 3 + headerLength) {
        return undefined;
    }
    let header: unknown;
    try {
        header = JSON.parse(decoder.decode(data.subarray(3, 3 + headerLength)));
    } catch {
        return undefined;
    }
    const parsed = binaryHeaderSchema.safeParse(header);
    if (!parsed.success) {
        return undefined;
    }
    return { header: parsed.data, payload: data.subarray(3 + headerLength) };
}

/** Bytes as base64, for the places binary has to ride inside JSON. */
export function encodeBase64(bytes: Uint8Array): string {
    let binary = "";
    for (const byte of bytes) {
        binary += String.fromCharCode(byte);
    }
    return btoa(binary);
}

/** Base64 back to bytes, or undefined when it is not base64. */
export function decodeBase64(value: string): Uint8Array | undefined {
    try {
        const binary = atob(value);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index += 1) {
            bytes[index] = binary.charCodeAt(index);
        }
        return bytes;
    } catch {
        return undefined;
    }
}

/**
 * Version vectors cross the wire as base64 because they live in JSON control frames.
 *
 * @alias Named for what is encoded, so a caller says which bytes these are.
 */
export const encodeVersion = encodeBase64;
/** @alias The reverse of {@link encodeVersion}. */
export const decodeVersion = decodeBase64;
