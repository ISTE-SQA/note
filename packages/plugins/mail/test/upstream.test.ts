import { senderOf } from "../src/lib/upstream.js";
import { avatarColours, initialsOf } from "../src/lib/avatar.js";
import type { MessageInfo } from "../src/lib/config.js";
import { describe, expect, it } from "vitest";

/**
 * **One person, one face** — in the mailbox and in the results beside it (ADR 0062).
 *
 * A hit the mail server answered with has no container here, so the row draws it from the two fields
 * the hit carries. Those fields used to be one: the display name, put into `from`, which is the field
 * that means the address. Every consequence of that was visible and none of it was obviously a bug —
 * `Bob Fischer` yielded the initial `B` instead of `BF`, because the local part of an "address" with
 * no `@` in it is the whole string; and the colour is a hash of the address, so hashing the name
 * landed somewhere else entirely. The reader saw `B` on pink beside `BF` on green, for one sender.
 *
 * So the test is the *agreement*, not the parsing: whatever the mailbox draws for a mirrored mail,
 * this has to draw for the same mail found upstream.
 */

/** What the mirror writes into a message's config, for the sender the tests use. */
const mirrored = { from: "bob@note.test", fromName: "Bob Fischer" } as unknown as MessageInfo;

describe("the sender of an upstream hit", () => {
    it("wears the same face as the same mail once it is mirrored", () => {
        const found = senderOf({
            locator: {},
            upstreamId: "1",
            mailbox: "INBOX",
            by: "Bob Fischer",
            byId: "bob@note.test"
        });

        expect(found && initialsOf(found)).toBe(initialsOf(mirrored));
        expect(found && avatarColours(found)).toEqual(avatarColours(mirrored));
        expect(initialsOf(mirrored)).toBe("BF");
    });

    it("is coloured by the address, so two people with one name are two circles", () => {
        const one = senderOf({
            locator: {},
            upstreamId: "1",
            mailbox: "INBOX",
            by: "Bob Fischer",
            byId: "bob@note.test"
        });
        const other = senderOf({
            locator: {},
            upstreamId: "2",
            mailbox: "INBOX",
            by: "Bob Fischer",
            byId: "bob@example.org"
        });

        expect(one && other && avatarColours(one)).not.toEqual(avatarColours(other));
    });

    it("does not repeat an address as a name, where the server gave no name", () => {
        const found = senderOf({
            locator: {},
            upstreamId: "1",
            mailbox: "INBOX",
            by: "bob@note.test",
            byId: "bob@note.test"
        });

        // The same as a mirrored mail whose sender had no display name: initials off the local part.
        expect(found?.fromName).toBe("");
        expect(found && initialsOf(found)).toBe("B");
    });

    it("still draws a face for a server that gives a name and nothing else", () => {
        const found = senderOf({ locator: {}, upstreamId: "1", mailbox: "INBOX", by: "Bob Fischer" });

        expect(found && initialsOf(found)).toBe("BF");
    });

    it("is nothing at all when the hit says nothing about who sent it", () => {
        expect(senderOf({ locator: {}, upstreamId: "1", mailbox: "INBOX" })).toBeUndefined();
        expect(senderOf(undefined)).toBeUndefined();
    });
});
