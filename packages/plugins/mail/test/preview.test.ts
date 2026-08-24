import { previewOf } from "../src/lib/preview";
import { describe, expect, it } from "vitest";

describe("previewOf", () => {
    it("takes the opening words as plain text", () => {
        expect(previewOf("# Deployment window\n\nWe are draining the replica at 18:00.")).toBe(
            "Deployment window We are draining the replica at 18:00."
        );
    });

    it("strips the link syntax a converted mail is full of", () => {
        expect(previewOf("Please [confirm your booking](https://example.test/confirm/abc123) today.")).toBe(
            "Please confirm your booking today."
        );
    });

    it("skips quoted text, so a reply does not read as the message it answers", () => {
        const reply = ["Yes, that works for me.", "", "> On Tuesday, Bob wrote:", "> Shall we say 12:30 at the usual?"];
        expect(previewOf(reply.join("\n"))).toBe("Yes, that works for me.");
    });

    it("falls back to the quotes when a message is nothing else", () => {
        expect(previewOf("> Shall we say 12:30?")).toBe("Shall we say 12:30?");
    });

    it("skips rules and image-only lines that would preview as nothing", () => {
        expect(previewOf("---\n\n![](https://example.test/spacer.gif)\n\nThe invoice is attached.")).toBe(
            "The invoice is attached."
        );
    });

    it("cuts on a word boundary and marks the cut", () => {
        const preview = previewOf("alpha bravo charlie delta echo foxtrot golf hotel india juliett", 30);
        expect(preview).toBe("alpha bravo charlie delta echo…");
        expect(preview.length).toBeLessThanOrEqual(31);
    });

    it("is empty for a message with no words in it", () => {
        expect(previewOf("\n\n---\n\n")).toBe("");
    });
});
