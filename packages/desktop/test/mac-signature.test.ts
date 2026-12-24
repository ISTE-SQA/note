import { describe, expect, it } from "vitest";
import { canBeReplaced, hasCertificate } from "../src/mac-signature.js";

/** What decides whether a Mac's copy looks for updates at all (ADR 0101). The texts are `codesign`'s own. */
describe("whether macOS would let an update in", () => {
    it("is no for an ad-hoc signature, which no other build can match", () => {
        expect(
            hasCertificate(
                "Identifier=org.note.desktop\nSignature=adhoc\nInfo.plist entries=30\nTeamIdentifier=not set"
            )
        ).toBe(false);
    });

    it("is yes for a certificate", () => {
        expect(hasCertificate("Identifier=org.note.desktop\nSignature size=9012\nTeamIdentifier=ABCDE12345")).toBe(
            true
        );
    });

    it("is no for something with no signature to read", async () => {
        // Everywhere but macOS there is no such question, and nothing is asked.
        expect(await canBeReplaced(import.meta.filename)).toBe(process.platform !== "darwin");
    });
});
