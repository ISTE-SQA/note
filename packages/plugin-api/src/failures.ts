/**
 * Reading a failure that came from the app rather than from the server.
 *
 * ### Why a plugin needs this
 *
 * A view that fetches something and catches has one string to show, and offline that string used to
 * be `Request failed with 503` — for a file whose bytes are on the disk, a listing the copy holds in
 * full, and a route that will never work without a server, identically. The desktop app knew which
 * of those it was and wrote it down; the shell's error envelope discarded it at the last hop.
 *
 * With the envelope fixed the message is a real sentence, and this is the rest of it: the two facts
 * a plugin can act on, without needing the shell's classes or the copy's internals.
 *
 * ### Using it
 *
 * ```ts
 * catch (error) {
 *     const offline = offlineFailure(error);
 *     failure.value = offline?.message ?? (error instanceof Error ? error.message : "That did not work");
 *     canWait.value = offline?.waiting ?? false;
 * }
 * ```
 *
 * Draw a `waiting` failure calmly — it is a thing that has not arrived yet, not a thing that broke —
 * and a non-`waiting` one as the refusal it is.
 */
export interface OfflineFailure {
    /** The app's own sentence about what happened. Never empty. */
    message: string;
    /**
     * Whether the copy is *meant* to be able to answer this, so waiting could change it.
     *
     * False means the route needs the server by design (`store/offline.ts` in the desktop app is the
     * table that decides), and no amount of waiting offline will produce an answer.
     */
    waiting: boolean;
}

/**
 * The offline reading of a caught value, or `undefined` when it is an ordinary failure.
 *
 * Structural on purpose: the error crosses from the shell into plugin code as a plain object with
 * these fields, and nothing here should need `instanceof` against a class a plugin cannot import.
 * A real server never sends `offline`, so this cannot swallow a 404 or a 403.
 */
export function offlineFailure(error: unknown): OfflineFailure | undefined {
    const failure = error as { code?: unknown; message?: unknown; copyable?: unknown } | null | undefined;
    if (!failure || failure.code !== "offline") {
        return undefined;
    }
    return {
        message:
            typeof failure.message === "string" && failure.message.length > 0
                ? failure.message
                : "There is no server, and this could not be answered from this machine.",
        waiting: failure.copyable === true
    };
}
