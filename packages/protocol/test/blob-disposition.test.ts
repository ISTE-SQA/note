import { describe, expect, it } from "vitest";
import { blobContentDisposition } from "../src/blobs.js";

/** The name a saved blob gets (`GET /api/blobs/:id/content`). */
describe("a blob's download name", () => {
    it("adds the extension its type says to a name that has none", () => {
        // A screenshot in a chat is named after the chat.
        expect(blobContentDisposition("Chat", "b1", true, "image/png")).toBe(
            `attachment; filename="Chat.png"; filename*=UTF-8''Chat.png`
        );
        expect(blobContentDisposition(undefined, "b1", true, "image/jpeg; charset=binary")).toContain(
            `filename="b1.jpg"`
        );
    });

    it("leaves a name that has one, and a type it does not know, alone", () => {
        expect(blobContentDisposition("photo.jpeg", "b1", true, "image/jpeg")).toContain(`filename="photo.jpeg"`);
        expect(blobContentDisposition("deck", "b1", false, "application/vnd.ms-powerpoint")).toBe(
            `inline; filename="deck"; filename*=UTF-8''deck`
        );
        expect(blobContentDisposition("Chat", "b1", true)).toContain(`filename="Chat"`);
    });
});
