import { describe, expect, it } from "vitest";
import { previewFor, PREVIEW_LIMIT } from "../service/source.js";
import { previewText } from "../src/lib/preview.js";

describe("the line under a room's name", () => {
    it("drops a quote, which is somebody else's words, and keeps the reply", () => {
        expect(previewText("[ ](https://chat.example/channel/general?msg=Xk3abc) Yes, Thursday works")).toBe(
            "Yes, Thursday works"
        );
        // Two quotes, one per line, as RocketChat writes a reply to two messages.
        expect(
            previewText(
                "[ ](https://chat.example/channel/a?msg=1)\n[ ](https://chat.example/channel/a?msg=2)\nBoth fine"
            )
        ).toBe("Both fine");
    });

    it("drops a pasted address, and names the site when the address is all there is", () => {
        expect(previewText("Look at this https://github.com/acme/widgets/pull/42 please")).toBe("Look at this please");
        expect(previewText("https://www.github.com/acme/widgets/pull/42")).toBe("github.com");
        expect(previewText("<https://example.org/a>")).toBe("example.org");
    });

    it("keeps the words of a link somebody gave words to", () => {
        expect(previewText("See [the agenda](https://example.org/agenda) for tomorrow")).toBe(
            "See the agenda for tomorrow"
        );
    });

    it("reads RocketChat's emphasis and emoji the way the transcript does", () => {
        expect(previewText("*really* ~not~ _sure_ :tada:")).toBe("really not sure 🎉");
        expect(previewText("run `npm test` first")).toBe("run npm test first");
    });

    it("drops a platform embed, and a quoted block when anything else was said", () => {
        expect(previewText("!embed[01a0f7ad-02e4-7d2a-a778-f44e37f6b379]\nHere is the plan")).toBe("Here is the plan");
        expect(previewText("> what time?\n\nAt nine")).toBe("At nine");
        // Nothing else was said: the quoted block is better than a blank row.
        expect(previewText("> what time?")).toBe("what time?");
    });

    it("is one line however many the message had", () => {
        expect(previewText("first line\nsecond line\n\n- a point\n- another")).toBe(
            "first line second line a point another"
        );
    });

    it("names nothing for a message that is only a quote", () => {
        expect(previewText("[ ](https://chat.example/channel/general?msg=Xk3abc)")).toBe("");
    });
});

describe("previewFor", () => {
    const message = {
        id: "m",
        at: "2026-10-01T10:00:00.000Z",
        updatedAt: "2026-10-01T10:00:00.000Z",
        authorId: "u",
        authorName: "Ben",
        username: "ben",
        system: false,
        replyCount: 0,
        reactions: []
    };

    it("caps the words, not the markup — a quote's address no longer eats the line", () => {
        const reply = "a".repeat(120);
        const stored = previewFor({
            ...message,
            markdown: `[ ](https://chat.example/channel/general?msg=${"x".repeat(60)}) ${reply}`
        });
        expect(stored.lastText).toBe(reply);
        expect(stored.lastText.length).toBeLessThanOrEqual(PREVIEW_LIMIT);
        expect(stored.lastBy).toBe("Ben");
    });

    it("falls back to the file's name when the message carried a file and no words", () => {
        const stored = previewFor({
            ...message,
            markdown: "",
            file: { id: "f", name: "plan.pdf", contentType: "application/pdf" }
        });
        expect(stored.lastText).toBe("plan.pdf");
    });

    it("shows what a forward forwarded, or the file it carried", () => {
        const link = "[ ](https://chat.example/channel/random?msg=ORIG)";
        const quote = { messageId: "ORIG", author: "anna", at: undefined };
        expect(
            previewFor({
                ...message,
                markdown: link,
                file: undefined,
                quotes: [{ ...quote, text: "Ship it", files: [] }]
            }).lastText
        ).toBe("Ship it");
        expect(
            previewFor({
                ...message,
                markdown: link,
                file: undefined,
                quotes: [{ ...quote, text: "", files: [{ id: "f", name: "build.png", contentType: "image/png" }] }]
            }).lastText
        ).toBe("build.png");
    });
});
