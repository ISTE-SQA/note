import type { SyncContainers } from "@note/protocol";
import { watermarkKey } from "./backfill.js";

/**
 * Where the copy stands — **two questions, and they are not the same one** (ADR 0103).
 *
 * The push and the walk both advance through the same monotonic `rev` clock, and for one release they
 * shared the same line in `meta` for how far they had got. That looked like a saving and was a hole:
 *
 * - `backfill.watermark` means **"every container up to here is here in full"** — its row, its
 *   text projection, its blob listing, its blob bytes. The walk writes it after fetching all of that.
 * - The push copies **rows**, and adopts documents so the CRDT arrives over the socket. It does not
 *   fetch a projection or a blob and was never meant to.
 *
 * With one line for both, a running app pushed the rows for everything that changed, wrote the walk's
 * watermark to the server's clock, and the walk's next pass then asked the feed for changes *since
 * that* — and was told there were none. So the bodies were never fetched: the row was in the copy, the
 * document arrived over the socket, and the text projection and the pictures simply were not there.
 * Offline search did not find the container and its attachments did not draw, on a machine whose copy
 * said it was complete. Nothing failed; the pass was told there was nothing to do.
 *
 * So the push keeps its own line, and reads the walk's only as a **floor**, and only for a push that
 * has never stood anywhere: a machine that filled its copy over HTTP and then connects should not be
 * sent all of it again, which was the good half of sharing the key. The cost is that the walk re-fetches
 * rows the push already delivered — idempotent, bounded, and much cheaper than the alternative.
 */

/** The push's own line. Kept apart from the walk's; see the module comment. */
export const pushWatermarkKey = "push.watermark";

interface Meta {
    meta(key: string): string | undefined;
    setMeta(key: string, value: string): void;
}

function read(store: Meta, key: string): number {
    const written = Number(store.meta(key));
    return Number.isInteger(written) && written > 0 ? written : 0;
}

/**
 * Where the push should resume: its own mark, and the walk's only when it has none.
 *
 * A copy filled over HTTP has no reason to be sent again, so a push that has never stood anywhere
 * starts where the walk got to.
 *
 * **Never the walk's mark over a mark of its own** (2026-12-14), although the walk's is the stronger
 * claim about the *copy*. The catch-up this answers is also how the **windows** hear what happened
 * while the socket was down: every row in it is applied to their stores and nudges the plugins
 * (`catchUpNudges`). The walk tells them nothing; it writes rows into the copy and moves its line.
 * The walk runs over HTTP, so it can run while the socket is still on its backoff, which is what
 * waking a laptop does. Floored by the walk's mark, the catch-up then started past every change the
 * walk had taken. The copy was right, but a mail read in the browser overnight stayed bold in the
 * open folder. So did a mail that arrived. The price of the lower mark is rows the walk already
 * copied, sent again once per connection. They are upserts, and no more than a push-only copy is
 * always sent.
 */
export function pushSince(store: Meta): number {
    const own = read(store, pushWatermarkKey);
    return own > 0 ? own : read(store, watermarkKey);
}

/**
 * How far the push has applied. **Never the walk's line**, whatever this number is: saying the rows
 * are here is not saying the bodies are.
 */
export function rememberPush(store: Meta, watermark: number): void {
    store.setMeta(pushWatermarkKey, String(watermark));
}

/**
 * What a pushed frame says about where this copy stands — **nothing at all, when it is live**
 * (ADR 0103).
 *
 * A frame the server sends because somebody changed a container goes to every connected reader
 * whatever it asked for, so its `watermark` and `complete` describe no position in this copy. They are
 * `0` and `true` on the wire because an app built before `live` existed reads both fields
 * unconditionally — which is exactly why a receiver that does the same reset its mark to zero on every
 * change and marked every level listed on the strength of one row. Its rows, removals and unreadable
 * ids are applied like any other frame's; only the position is not its to give.
 *
 * `undefined` is therefore "apply it, and stand where you stood".
 */
export function pushedPosition(
    batch: Pick<SyncContainers, "watermark" | "complete" | "live">
): { watermark: number; complete: boolean } | undefined {
    if (batch.live) {
        return undefined;
    }
    return { watermark: batch.watermark, complete: batch.complete };
}
