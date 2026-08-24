import { embedQuotes, embeddedIds, quoteLink, quotedIds, unembedQuotes } from "../src/lib/quote.js";
import { describe, expect, it } from "vitest";

/**
 * A quote is a link on the way in and an embed on the way out, and this is the pair of translations.
 *
 * The shapes here are copied from what a real 7.x server produced and accepted — the link form with
 * its single-space label, and the fact that only the host and `msg` are read.
 */

const A = "019ffb5d-5266-79fb-9868-0700730a6192";
const B = "01a00bc3-e18a-7e4d-8fd3-66d8c240f870";

describe("a link to a message", () => {
    it("is written the way RocketChat writes one", () => {
        expect(quoteLink("http://localhost:3000", "abc123")).toBe("[ ](http://localhost:3000/?msg=abc123)");
    });

    it("takes a path for the benefit of anybody reading the raw text", () => {
        expect(quoteLink("http://localhost:3000", "abc123", "channel/general")).toBe(
            "[ ](http://localhost:3000/channel/general?msg=abc123)"
        );
    });

    it("does not double the slash when the site address has one", () => {
        expect(quoteLink("http://localhost:3000/", "abc")).toBe("[ ](http://localhost:3000/?msg=abc)");
    });
});

describe("reading quotes out of a message", () => {
    it("finds the message that was quoted", () => {
        expect(quotedIds("[ ](http://localhost:3000/channel/general?msg=Ych8Qo) and my answer")).toEqual(["Ych8Qo"]);
    });

    it("ignores an ordinary link", () => {
        expect(quotedIds("see [the docs](https://example.com/page?x=1)")).toEqual([]);
    });

    it("ignores a link with a query but no message", () => {
        expect(quotedIds("[ ](https://example.com/page?utm=1)")).toEqual([]);
    });
});

describe("a quote coming in", () => {
    const resolve = (id: string): string | undefined => (id === "Ych8Qo" ? A : undefined);

    it("becomes an embed of the message it quotes", () => {
        expect(embedQuotes("[ ](http://localhost:3000/channel/general?msg=Ych8Qo) and my answer", resolve)).toBe(
            `!embed[${A}]{mode=embed} and my answer`
        );
    });

    it("is left as a link when that message is not mirrored here", () => {
        const text = "[ ](http://localhost:3000/channel/other?msg=NotHere) hello";
        expect(embedQuotes(text, resolve)).toBe(text);
    });

    it("leaves everything else alone", () => {
        const text = "read [the docs](https://example.com/a?b=1), then `[ ](x)`";
        expect(embedQuotes(text, resolve)).toBe(text);
    });

    it("handles a message that quotes two", () => {
        const both = (id: string): string | undefined => (id === "one" ? A : id === "two" ? B : undefined);
        expect(embedQuotes("[ ](http://h/?msg=one) [ ](http://h/?msg=two) yes", both)).toBe(
            `!embed[${A}]{mode=embed} !embed[${B}]{mode=embed} yes`
        );
    });
});

describe("an embed going out", () => {
    const link = (id: string): string | undefined =>
        id === A ? quoteLink("http://localhost:3000", "Ych8Qo") : undefined;

    it("becomes the link RocketChat expects", () => {
        expect(unembedQuotes(`!embed[${A}]{mode=embed}\n\nquite right`, link)).toBe(
            "[ ](http://localhost:3000/?msg=Ych8Qo)\n\nquite right"
        );
    });

    it("leaves an embed of something that is not a message for the renderer", () => {
        const text = `!embed[${B}]{mode=embed}`;
        expect(unembedQuotes(text, link)).toBe(text);
    });

    it("survives a round trip", () => {
        const going = unembedQuotes(`!embed[${A}]{mode=embed} yes`, link);
        expect(embedQuotes(going, (id) => (id === "Ych8Qo" ? A : undefined))).toBe(`!embed[${A}]{mode=embed} yes`);
    });

    it("lists what is embedded, so the composer knows what to ask about", () => {
        expect(embeddedIds(`a !embed[${A}]{mode=embed} b !embed[${B}] c`)).toEqual([A, B]);
    });
});
