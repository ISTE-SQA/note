import { describe, expect, it } from "vitest";
import { parseMailto } from "../src/lib/mailto";

describe("parseMailto", () => {
    it("reads the recipients, the copies, the subject and the body", () => {
        expect(
            parseMailto(
                "mailto:anna@example.org,ben@example.org?cc=chris@example.org&subject=Lunch%3F&body=Line%20one%0D%0ALine%20two"
            )
        ).toEqual({
            to: ["anna@example.org", "ben@example.org"],
            cc: ["chris@example.org"],
            subject: "Lunch?",
            body: "Line one\nLine two"
        });
    });

    it("takes recipients from `to=` too, in any case, and keeps a plus sign", () => {
        expect(parseMailto("MAILTO:?To=anna%2Bnote@example.org&SUBJECT=1+1")).toEqual({
            to: ["anna+note@example.org"],
            cc: [],
            subject: "1+1",
            body: ""
        });
    });

    it("drops a blind copy rather than showing it to everybody", () => {
        expect(parseMailto("mailto:anna@example.org?bcc=secret@example.org")?.cc).toEqual([]);
    });

    it("is nothing for a link that is not a mailto", () => {
        expect(parseMailto("https://example.org")).toBeUndefined();
    });
});
