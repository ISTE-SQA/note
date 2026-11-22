import { describe, expect, it } from "vitest";
import { simpleParser } from "mailparser";
import { toMessage } from "../service/parsed-mail.js";
import { messageIdsIn } from "../src/lib/thread.js";

/**
 * What a mail says about the conversation it belongs to, read out of the headers as they arrived.
 *
 * This suite exists because of one production account: a client wrote `References` with commas and
 * no spaces, nothing could split it, and the whole header became the id the conversation was keyed
 * by. Every reply in that exchange opened a conversation of its own. The fixtures here are the
 * shapes real clients actually send, and two of them are the ones `mailparser` alone gets wrong.
 */

async function read(headers: string) {
    const raw = `From: Bob <bob@note.test>\r\nTo: alice@note.test\r\nSubject: Re: Lunch\r\nMessage-ID: <new@note.test>\r\n${headers}\r\n\r\nbody\r\n`;
    return toMessage(await simpleParser(raw), 7, "INBOX", false);
}

describe("the ids a mail names", () => {
    it("reads a list separated the way the grammar says", async () => {
        const message = await read("References: <a@x.test> <b@y.test> <c@z.test>");

        expect(message.references).toEqual(["<a@x.test>", "<b@y.test>", "<c@z.test>"]);
    });

    it("reads one separated by commas, which is what split the exchange in two", async () => {
        // `mailparser` splits on whitespace alone, so this came back as a single id holding the lot.
        const message = await read("References: <a@x.test>,<b@y.test>,<c@z.test>");

        expect(message.references).toEqual(["<a@x.test>", "<b@y.test>", "<c@z.test>"]);
        expect(message.references[0]).toBe("<a@x.test>");
    });

    it("reads one separated by commas and spaces, where the parse leaves `,>` on every id", async () => {
        const message = await read("References: <a@x.test>, <b@y.test>, <c@z.test>");

        expect(message.references).toEqual(["<a@x.test>", "<b@y.test>", "<c@z.test>"]);
    });

    it("reads one folded across lines, as a long chain always is", async () => {
        const message = await read("References: <a@x.test>,\r\n <b@y.test>,\r\n\t<c@z.test>");

        expect(message.references).toEqual(["<a@x.test>", "<b@y.test>", "<c@z.test>"]);
    });

    it("takes one id out of an In-Reply-To holding more than one", async () => {
        const message = await read("In-Reply-To: <a@x.test>, <b@y.test>");

        expect(message.inReplyTo).toBe("<a@x.test>");
    });

    it("says nothing about a conversation when the mail names none", async () => {
        const message = await read("X-Mailer: something");

        expect(message.references).toEqual([]);
        expect(message.inReplyTo).toBeUndefined();
    });
});

describe("the ids in a value", () => {
    it("ignores whatever was put between them", () => {
        expect(messageIdsIn("<a@x> <b@y>")).toEqual(["<a@x>", "<b@y>"]);
        expect(messageIdsIn("<a@x>,<b@y>")).toEqual(["<a@x>", "<b@y>"]);
        expect(messageIdsIn("<a@x>;\n\t<b@y>")).toEqual(["<a@x>", "<b@y>"]);
    });

    it("places a sender that wrote no brackets rather than dropping it", () => {
        expect(messageIdsIn("a@x, b@y")).toEqual(["a@x", "b@y"]);
    });

    it("answers with nothing for nothing", () => {
        expect(messageIdsIn(undefined)).toEqual([]);
        expect(messageIdsIn("")).toEqual([]);
        expect(messageIdsIn("   ")).toEqual([]);
    });
});
