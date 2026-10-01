import { describe, expect, it } from "vitest";
import { isInlinePicture, otherThan, partyAvatar, partyLabel, type RowParty } from "../src/lib/config.js";
import { readSummary, summarise } from "../src/lib/thread.js";
import type { Container } from "@note/protocol";

/**
 * Who a row in `Sent` and `Drafts` is **with**.
 *
 * Those two folders hold our own mail, so the sender column there was this account's own name on every
 * row — forty rows saying the one thing the reader already knew. They name the other party instead, and
 * the cases below are the four shapes a folder listing draws, because each reaches the answer from a
 * different direction and two of them reach it from `from` rather than from `to`.
 */

const MINE = "alice@note.test";

function party(over: Partial<RowParty>): RowParty {
    return { from: "", sender: "", to: [], ...over };
}

function message(config: Record<string, unknown>): Container {
    return { id: "m1", type: "mail-message", config } as unknown as Container;
}

describe("striking ourselves out of a mail's addresses", () => {
    it("leaves the person we wrote to", () => {
        expect(otherThan(["bob@note.test", MINE], MINE)).toEqual(["bob@note.test"]);
    });

    it("ignores the case the far end happened to use", () => {
        expect(otherThan(["Alice@Note.Test", "bob@note.test"], MINE)).toEqual(["bob@note.test"]);
    });

    it("says a copied address once", () => {
        expect(otherThan(["bob@note.test", "bob@note.test"], MINE)).toEqual(["bob@note.test"]);
    });

    it("strikes out nobody when the account's address is not known yet", () => {
        // The list reads it from the account one request behind the rows, and an empty `own` must not
        // mean "every address matches".
        expect(otherThan(["bob@note.test", MINE], "")).toEqual(["bob@note.test", MINE]);
    });
});

describe("the name a folder of our own mail puts on a row", () => {
    it("names the recipient of a mail we sent", () => {
        const row = party({ from: "Alice", sender: MINE, to: ["bob@note.test"] });

        expect(partyLabel(row, MINE)).toBe("bob@note.test");
    });

    it("names the other side of a conversation whose newest message is theirs", () => {
        // A conversation started in `Sent` collects the replies to it, so the summary's `latest` is
        // routinely inbound: `to` is us, and the person the row is about is the sender. This is the
        // case that made the sender worth passing in behind the recipients.
        const row = party({ from: "Bob Fischer", sender: "bob@note.test", to: [MINE] });

        expect(partyLabel(row, MINE)).toBe("bob@note.test");
    });

    it("names everybody a mail went to", () => {
        const row = party({ from: "Alice", sender: MINE, to: ["bob@note.test", "carol@note.test"] });

        expect(partyLabel(row, MINE)).toBe("bob@note.test, carol@note.test");
    });

    it("names the recipients of an unsent draft, which has no sender at all", () => {
        const row = party({ from: "bob@note.test", sender: "", to: ["bob@note.test"] });

        expect(partyLabel(row, MINE)).toBe("bob@note.test");
    });

    it("says our own address for a mail we sent to ourselves rather than saying nothing", () => {
        const row = party({ from: "Alice", sender: MINE, to: [MINE] });

        expect(partyLabel(row, MINE)).toBe(MINE);
    });

    it("falls back to the sender for a conversation summarised before recipients were kept", () => {
        // `ThreadSummary.latest` gained `to` after those summaries were written, so the row has no
        // recipients to show until the next message or the daily reconcile rewrites one. A blank
        // column on some rows and not others reads as a broken list.
        const row = party({ from: "Bob Fischer", sender: "bob@note.test", to: [] });

        expect(partyLabel(row, MINE)).toBe("bob@note.test");
    });
});

describe("the circle beside that name", () => {
    it("is the person the column names, not the sender", () => {
        const row = party({ from: "Alice", sender: MINE, to: ["bob@note.test"] });

        expect(partyAvatar(row, MINE)).toEqual({ from: "bob@note.test", fromName: "" });
    });

    it("is nothing when there is nobody left to draw, so the caller keeps the sender's own", () => {
        expect(partyAvatar(party({ from: "Alice", sender: MINE, to: [MINE] }), MINE)).toBeUndefined();
    });
});

describe("a conversation's stored summary", () => {
    it("keeps the newest message's recipients, which is what a `Sent` row is drawn from", () => {
        const summary = summarise([
            message({ from: "bob@note.test", to: [MINE], date: "2026-09-01T10:00:00.000Z", seen: true }),
            message({
                from: MINE,
                to: ["bob@note.test", "carol@note.test"],
                date: "2026-09-02T10:00:00.000Z",
                seen: true
            })
        ]);

        expect(summary.latest?.to).toEqual(["bob@note.test", "carol@note.test"]);
    });

    it("reads one written before it carried them as holding none, rather than refusing it", () => {
        const stored = {
            count: 1,
            unread: false,
            drafts: 0,
            latest: {
                id: "m1",
                from: "bob@note.test",
                fromName: "Bob",
                date: "2026-09-01T10:00:00.000Z",
                preview: "hi"
            }
        };

        const summary = readSummary({ config: { summary: stored } } as unknown as Container);

        expect(summary?.latest?.to).toEqual([]);
        expect(summary?.latest?.from).toBe("bob@note.test");
    });
});

describe("a picture in a mail's body is not one of its attachments", () => {
    const file = (config: Record<string, unknown>) => ({ id: "f", type: "file", config }) as unknown as Container;
    const html = { id: "m", type: "mail-message", config: { htmlBlobId: "b" } } as unknown as Container;
    const plain = { id: "m", type: "mail-message", config: {} } as unknown as Container;

    it("is an image with a cid, in a mail with HTML to show it in", () => {
        expect(isInlinePicture(file({ cid: "logo@x", contentType: "image/png" }), html)).toBe(true);
    });

    it("leaves everything else an attachment", () => {
        expect(isInlinePicture(file({ contentType: "image/png" }), html)).toBe(false);
        expect(isInlinePicture(file({ cid: "doc@x", contentType: "application/pdf" }), html)).toBe(false);
        // Nowhere to show it: a plain-text mail's picture is something the sender attached.
        expect(isInlinePicture(file({ cid: "logo@x", contentType: "image/png" }), plain)).toBe(false);
    });
});
