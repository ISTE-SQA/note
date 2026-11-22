import { describe, expect, it } from "vitest";
import { newReactions } from "../service/mirror/messages.js";

/**
 * Which reactions are new (ADR 0037's trigger delivery, the `rocketchat.reaction` half).
 *
 * RocketChat reports a message's **whole** reaction map every time the mirror re-reads it, so
 * "something changed" is not a signal — the diff is. The two cases below are the ones that make a
 * count useless and pairs necessary, and both happen constantly in a busy room.
 */
describe("new reactions", () => {
    it("reports one that arrived", () => {
        expect(
            newReactions(
                [{ emoji: ":pushpin:", usernames: ["ana"] }],
                [{ emoji: ":pushpin:", usernames: ["ana", "ben"] }]
            )
        ).toEqual([{ emoji: ":pushpin:", username: "ben" }]);
    });

    it("reports nothing when nothing moved", () => {
        const same = [{ emoji: ":pushpin:", usernames: ["ana"] }];
        expect(newReactions(same, same)).toEqual([]);
    });

    it("reports a second emoji from somebody who had already reacted", () => {
        expect(
            newReactions(
                [{ emoji: ":pushpin:", usernames: ["ana"] }],
                [
                    { emoji: ":pushpin:", usernames: ["ana"] },
                    { emoji: ":white_check_mark:", usernames: ["ana"] }
                ]
            )
        ).toEqual([{ emoji: ":white_check_mark:", username: "ana" }]);
    });

    /** The case a count gets wrong: one removed and one added is a net of zero and two events. */
    it("sees an arrival even when another reaction left at the same time", () => {
        expect(
            newReactions(
                [{ emoji: ":pushpin:", usernames: ["ana", "ben"] }],
                [{ emoji: ":pushpin:", usernames: ["ana", "cara"] }]
            )
        ).toEqual([{ emoji: ":pushpin:", username: "cara" }]);
    });

    it("reports nothing for a reaction that was taken away", () => {
        expect(newReactions([{ emoji: ":pushpin:", usernames: ["ana"] }], [])).toEqual([]);
    });

    it("reports every reaction on a message that had none", () => {
        expect(newReactions(undefined, [{ emoji: ":pushpin:", usernames: ["ana", "ben"] }])).toEqual([
            { emoji: ":pushpin:", username: "ana" },
            { emoji: ":pushpin:", username: "ben" }
        ]);
    });

    /**
     * `before` comes out of `container.config`, written by whichever build of this plugin stored it.
     * A shape this one does not recognise must read as "nothing was there" rather than throw — the
     * mirror is in the middle of a sync loop that stops at the first failure.
     */
    it("treats stored rubbish as nothing rather than failing the sync", () => {
        for (const junk of [null, "reactions", 7, {}, [null], [{ emoji: 3 }], [{ emoji: ":x:" }]]) {
            expect(newReactions(junk, [{ emoji: ":x:", usernames: ["ana"] }])).toEqual([
                { emoji: ":x:", username: "ana" }
            ]);
        }
    });

    it("keeps a stored entry whose username list has rubbish in it", () => {
        expect(
            newReactions([{ emoji: ":x:", usernames: ["ana", 4, null] }], [{ emoji: ":x:", usernames: ["ana", "ben"] }])
        ).toEqual([{ emoji: ":x:", username: "ben" }]);
    });
});
