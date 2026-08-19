import { z } from "zod";
import { idSchema } from "./ids.js";
import { docKindSchema } from "./sync.js";

/**
 * Binary framing for CRDT payloads.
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
    })
]);

export type BinaryHeader = z.infer<typeof binaryHeaderSchema>;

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

export function encodeBinaryFrame(header: BinaryHeaderInput, payload: Uint8Array): Uint8Array {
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

/** Version vectors cross the wire as base64 because they live in JSON control frames. */
export function encodeVersion(bytes: Uint8Array): string {
    let binary = "";
    for (const byte of bytes) {
        binary += String.fromCharCode(byte);
    }
    return btoa(binary);
}

export function decodeVersion(value: string): Uint8Array | undefined {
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
