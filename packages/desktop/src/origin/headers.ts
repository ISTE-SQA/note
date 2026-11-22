/**
 * The headers that say where an answer to the window came from (ADR 0002, 0135): offline out of the
 * copy, early out of the copy, or asked for early by the window itself.
 *
 * A module of its own because every part of the origin writes or reads one of them — the request
 * timing, every answer out of the copy, the outbox's 202 — and the shell's verdict on being offline
 * is built from what they say.
 */

/** Answers that say so, rather than pretending the server said them. */
export const offlineHeader = "x-note-offline";

/**
 * A read the window will draw from the copy at once and then ask the server again (ADR 0135).
 * Sent by the shell on roots, children, by-id, batch and the two body reads; a server ignores it.
 */
export const copyFirstHeader = "x-note-copy-first";

/** On an answer given out of the copy ahead of the server — not offline, just early. */
export const fromCopyHeader = "x-note-from-copy";
