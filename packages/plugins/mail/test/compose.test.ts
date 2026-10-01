import type { MessageInfo } from "../src/lib/config";
import { draftFor, parseAddresses, prefixed, quote } from "../src/lib/compose";
import { describe, expect, it } from "vitest";

const message: MessageInfo = {
    uid: 1,
    messageId: "<abc@note.test>",
    // The third message of a conversation that started somewhere else — which is what a reply is
    // usually answering, and the case the References header used to get wrong.
    threadKey: "<root@note.test>",
    from: "bob@note.test",
    fromName: "Bob Fischer",
    to: ["alice@note.test", "carol@note.test"],
    cc: ["dave@note.test"],
    date: "2026-08-13T09:00:00.000Z",
    seen: true,
    hasAttachments: false,
    preview: "hello"
};

describe("prefixed", () => {
    it("adds the prefix once", () => {
        expect(prefixed("Lunch", "Re")).toBe("Re: Lunch");
        expect(prefixed("Re: Lunch", "Re")).toBe("Re: Lunch");
    });

    it("recognises the prefixes other clients write", () => {
        expect(prefixed("AW: Mittagessen", "Re")).toBe("Re: Mittagessen");
        expect(prefixed("FW: deck", "Fwd")).toBe("Fwd: deck");
        expect(prefixed("RE : spaced", "Re")).toBe("Re: spaced");
    });

    it("replaces the other prefix rather than stacking it", () => {
        expect(prefixed("Re: Lunch", "Fwd")).toBe("Fwd: Lunch");
    });
});

describe("draftFor", () => {
    const options = { subject: "Lunch", mine: "alice@note.test" };

    it("replies to the sender alone", () => {
        const draft = draftFor("reply", message, options);
        expect(draft.to).toEqual(["bob@note.test"]);
        expect(draft.cc).toEqual([]);
        expect(draft.subject).toBe("Re: Lunch");
        expect(draft.inReplyTo).toBe("<abc@note.test>");
        // Root first, then what is being answered. The first entry is what every client threads on —
        // including this plugin's own mirror when the copy comes back from `Sent`.
        expect(draft.references).toEqual(["<root@note.test>", "<abc@note.test>"]);
    });

    it("does not repeat the root when the reply answers it", () => {
        const draft = draftFor("reply", { ...message, threadKey: "<abc@note.test>" }, options);
        expect(draft.references).toEqual(["<abc@note.test>"]);
    });

    it("replies to everyone except me", () => {
        const draft = draftFor("replyAll", message, options);
        expect(draft.to).toEqual(["bob@note.test"]);
        // Carol and Dave, but not Alice: a reply-all that copies you sends you your own mail, and on
        // a mirror that re-reads the mailbox it grows the thread every time you answer.
        expect(draft.cc).toEqual(["carol@note.test", "dave@note.test"]);
    });

    it("does not put the sender in both To and Cc", () => {
        const both: MessageInfo = { ...message, to: ["bob@note.test", "carol@note.test"] };
        const draft = draftFor("replyAll", both, options);
        expect(draft.to).toEqual(["bob@note.test"]);
        expect(draft.cc).toEqual(["carol@note.test", "dave@note.test"]);
    });

    it("forwards to nobody, with no threading", () => {
        const draft = draftFor("forward", message, options);
        expect(draft.to).toEqual([]);
        expect(draft.subject).toBe("Fwd: Lunch");
        expect(draft.inReplyTo).toBeUndefined();
        expect(draft.references).toEqual([]);
    });
});

describe("quote", () => {
    it("heads the quote with who, to whom, when and what", () => {
        const quoted = quote(message, "Lunch", "Shall we say 12:30?");
        expect(quoted).toContain("> Shall we say 12:30?");
        expect(quoted).toContain("**From:** Bob Fischer <bob@note.test>");
        // Angle brackets on every address, not just the sender's: a bare one does not survive the
        // editor's renderer, which is how the quoted `To:` line came out empty.
        expect(quoted).toContain("**To:** <alice@note.test>, <carol@note.test>");
        expect(quoted).toContain("**Cc:** <dave@note.test>");
        expect(quoted).toContain("**Subject:** Lunch");
    });

    it("names a sender with no name once", () => {
        expect(quote({ ...message, fromName: "" }, "Lunch", "hi")).toContain("**From:** <bob@note.test>\n");
    });

    it("marks every line, including the empty ones", () => {
        const quoted = quote(message, "Lunch", "one\n\ntwo");
        expect(quoted).toContain("> one");
        expect(quoted).toContain("> two");
        // An unmarked blank line inside a quote ends the block quote in most markdown renderers.
        expect(quoted).not.toMatch(/\n\n> two/);
    });
});

describe("parseAddresses", () => {
    it("splits on commas and semicolons, and drops repeats", () => {
        expect(parseAddresses("a@b.test, c@d.test; a@B.test ,")).toEqual(["a@b.test", "c@d.test"]);
    });
});
