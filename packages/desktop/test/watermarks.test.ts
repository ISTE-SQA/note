import { describe, expect, it } from "vitest";
import { watermarkKey } from "../src/store/backfill.js";
import { pushedPosition, pushSince, pushWatermarkKey, rememberPush } from "../src/store/watermarks.js";

/**
 * Two watermarks, because "the rows are here" and "the bodies are here" are different claims.
 *
 * They shared a line for one release, and the failure had no symptom at the point it happened: the
 * push wrote the walk's watermark to the server's clock, the walk's next pass asked the feed what had
 * changed since *that*, was told nothing, and therefore never fetched the text projections or the
 * blobs for any of it. The rows were in the copy and the copy said it was complete, so offline search
 * simply did not find those containers and their pictures did not draw.
 *
 * The test that would have caught it is this small, which is the argument for the logic living in a
 * module rather than in `main.ts` where nothing can import it.
 */

function store(initial: Record<string, string> = {}) {
    const values = new Map(Object.entries(initial));
    return {
        meta: (key: string) => values.get(key),
        setMeta: (key: string, value: string) => void values.set(key, value),
        all: () => Object.fromEntries(values)
    };
}

describe("the copy's two watermarks", () => {
    it("never moves the walk's, however far the push gets", () => {
        const meta = store({ [watermarkKey]: "100" });

        rememberPush(meta, 900_000);

        // The whole of the bug: the walk still has everything above 100 to fetch bodies for.
        expect(meta.meta(watermarkKey)).toBe("100");
        expect(meta.meta(pushWatermarkKey)).toBe("900000");
    });

    it("resumes from the walk's mark when a copy was filled over HTTP", () => {
        // A machine that walked its whole copy and has never had a push. Asking for everything again
        // would be the socket re-sending a workspace this disk already holds.
        expect(pushSince(store({ [watermarkKey]: "645814" }))).toBe(645_814);
    });

    it("resumes from its own mark when that is further on", () => {
        expect(pushSince(store({ [watermarkKey]: "100", [pushWatermarkKey]: "900" }))).toBe(900);
    });

    it("resumes from its own mark when a walk has run past it, because the windows are told by the push", () => {
        // A laptop wakes: the walk's tick runs over HTTP while the socket is still on its backoff, and
        // copies the mail somebody read in the browser overnight. Resuming from the walk's mark asked
        // for nothing after it, so the windows were never sent that row and the mail stayed bold.
        expect(pushSince(store({ [watermarkKey]: "900", [pushWatermarkKey]: "100" }))).toBe(100);
    });

    it("asks for everything when it holds nothing, and is not fooled by nonsense", () => {
        expect(pushSince(store())).toBe(0);
        // A `meta` line that is not a number at all — an interrupted write, an older build — must read
        // as "this copy holds nothing" rather than as `NaN`, which compares false against everything
        // and would silently mean the same thing by accident.
        expect(pushSince(store({ [watermarkKey]: "", [pushWatermarkKey]: "not-a-number" }))).toBe(0);
        expect(pushSince(store({ [pushWatermarkKey]: "-5" }))).toBe(0);
    });
});

/**
 * A live frame's watermark is not a position (L5, the 2026-09-17 review; ADR 0103).
 *
 * The server sends `watermark: 0, complete: true` on every announce, because an app built before
 * `live` existed reads both fields whatever the frame is. A receiver that did the same reset its mark
 * to zero every time anybody changed anything — a full ACL-scoped copy on the next reconnect — and
 * claimed every level was listed on the strength of one row.
 */
describe("what a pushed frame says about where the copy stands", () => {
    it("gives no position for a frame that is somebody's change arriving", () => {
        expect(pushedPosition({ watermark: 0, complete: true, live: true })).toBeUndefined();
    });

    it("gives the position on a frame answering this connection's own question", () => {
        expect(pushedPosition({ watermark: 4_211, complete: false })).toEqual({
            watermark: 4_211,
            complete: false
        });
        expect(pushedPosition({ watermark: 4_211, complete: true })).toEqual({ watermark: 4_211, complete: true });
    });
});
