import type { RawData } from "ws";

/*
 * What a text frame may cost before anybody looks at it (security review 2026-12-14, H1 and M7).
 *
 * The socket is compressed (ADR 0216), and `ws` caps a frame at its inflated size with no ratio cap:
 * 8 MiB of `[{},{},…]` is 8 KiB on the wire and half a second to a second of blocked event loop to
 * `JSON.parse`. The upgrade needs no credential — the token is in the first frame — so before this
 * module anybody could send one of those a second and hold the single loop every request, socket and
 * document runs on. The checks here are made on the raw length, before parsing.
 *
 * `ws`'s own `maxPayload` stays at 8 MiB for the whole server: it is an option of the server, not of a
 * connection (the receiver copies it when the socket opens and offers no way to change it), and a
 * signed-in socket's binary CRDT updates need it. Inflating a frame happens on libuv's thread pool, not
 * on the loop, so what an outsider can still make this process do is inflate one frame and close.
 */

/**
 * The largest text frame a socket may send before its hello has been accepted.
 *
 * What legitimately comes then: a `hello` (an access token, well under 2 KiB), a `serviceHello` (a
 * service token), and the reads the shell pipelines behind its hello (ADR 0138) — a `containerBatch`
 * of a hundred ids is under 4 KiB. Writes wait for `welcome` in every client.
 */
export const preHelloTextBytes = 16 * 1024;

/**
 * The largest text frame after the hello: HTTP's `bodyLimit` (`http/server.ts`), so the socket carries
 * no larger a body than the route it stands for would accept.
 *
 * A create carrying `crdt` (ADR 0223) is allowed eight million characters by its schema, and the socket
 * used to carry all of it; over HTTP the same create was always refused past a megabyte. It is refused
 * on both now — with an `error` naming the call, so the caller is told that nothing ran. Binary CRDT
 * updates are not text frames and keep the 8 MiB of `maxPayload`.
 */
export const textFrameBytes = 1024 * 1024;

/** How many bad frames a signed-in socket may send in {@link badFrameWindowMs} before it is closed. */
const badFramesAllowed = 8;
const badFrameWindowMs = 60_000;

/** The close code for a frame over its cap before the hello (RFC 6455 "message too big"). */
export const closeTooBig = 1009;
/** The close code for a socket that kept sending frames the server could not use ("policy violation"). */
export const closePolicy = 1008;

/** A frame's length in bytes, whichever shape `ws` delivered it in. */
export function byteLengthOf(raw: RawData): number {
    if (Array.isArray(raw)) {
        return raw.reduce((total, chunk) => total + chunk.length, 0);
    }
    return raw.byteLength;
}

const requestIdPattern =
    /^\s*\{\s*"channel"\s*:\s*"system"\s*,\s*"type"\s*:\s*"request"\s*,\s*"id"\s*:\s*"([^"\\]{8,64})"/;

/**
 * The `id` of a `request` frame too large to parse, read off its first bytes — or undefined.
 *
 * Both clients write `channel`, `type` and `id` first (`client/src/lib/connection.ts`,
 * `desktop/src/sync/gateway/calls.ts`), so the refusal can name the call it refuses and the caller's
 * promise is settled — told that nothing ran — rather than left for its timeout. A frame written in
 * another order is refused without a name, which is what any unparsed frame got before.
 */
export function requestIdOf(raw: RawData): string | undefined {
    const first = Array.isArray(raw) ? raw[0] : raw;
    if (!first) {
        return undefined;
    }
    // A view of the first bytes, never a copy of the frame.
    const head = Buffer.isBuffer(first)
        ? first.subarray(0, 256)
        : Buffer.from(first, 0, Math.min(256, first.byteLength));
    return requestIdPattern.exec(head.toString("utf8"))?.[1];
}

/**
 * Counts one signed-in socket's bad frames — too large, or not a message the protocol knows — in a
 * fixed window. An unauthenticated socket gets no count: its first bad frame closes it.
 */
export class BadFrames {
    private count = 0;
    private since = 0;

    /** Counts one; answers whether the socket has now had more than it may and should be closed. */
    add(now = Date.now()): boolean {
        if (now - this.since >= badFrameWindowMs) {
            this.since = now;
            this.count = 0;
        }
        this.count += 1;
        return this.count > badFramesAllowed;
    }
}

/** Two documents' worth of the shell's 20 frames a second, with a burst of two seconds. */
const presenceFramesPerSecond = 40;
const presenceFramesBurst = 80;
/** A drawing sending its largest stroke at its own rate is about 450 KiB a second. */
const presenceBytesPerSecond = 512 * 1024;
const presenceBytesBurst = 1024 * 1024;

/**
 * The presence budget of one socket: frames and bytes, each a token bucket (M7).
 *
 * Presence is relayed to every co-reader of a document, so one socket's `awareness` is that many
 * sockets' traffic. What the clients send is far under this: the shell throttles a document's
 * presence to one frame per 50 ms (`client/src/lib/document.ts`) and a drawing to one per 80 ms, the
 * largest state being a drawing's unfinished stroke, capped at 32 KiB (`excalidraw/src/lib/presence.ts`).
 * A frame over the budget is dropped, not refused: presence is last-write-wins and the next frame
 * carries the whole state again.
 */
export class PresenceBudget {
    private frames = presenceFramesBurst;
    private bytes = presenceBytesBurst;
    private at = Date.now();

    /** Spends one frame of `size` bytes; answers false, spending nothing, when the budget has no room. */
    spend(size: number, now = Date.now()): boolean {
        const elapsed = Math.max(0, now - this.at) / 1000;
        this.at = now;
        this.frames = Math.min(presenceFramesBurst, this.frames + elapsed * presenceFramesPerSecond);
        this.bytes = Math.min(presenceBytesBurst, this.bytes + elapsed * presenceBytesPerSecond);
        if (this.frames < 1 || this.bytes < size) {
            return false;
        }
        this.frames -= 1;
        this.bytes -= size;
        return true;
    }
}
