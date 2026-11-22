import { simpleParser } from "mailparser";
import { describe, expect, it } from "vitest";
import { decodeFlowed } from "../service/flowed.js";
import { toMessage } from "../service/parsed-mail.js";
import { splitQuoted } from "../src/lib/quoted";

/**
 * `format=flowed` unwrapped per quote depth (RFC 3676), which `mailparser`'s own decoder does not do.
 *
 * The shape is a real reply from Thunderbird: written above the quote, a German attribution, the
 * quoted mail wrapped at 72 columns with trailing spaces, and the signature under the quote.
 */
const flowedReply = [
    "Sollen wir den Weg gehen?",
    "",
    "Viele Grüße",
    "Steffen",
    "",
    "Am 27.08.26 um 02:06 schrieb Weber, Anna:",
    "> Hallo,",
    ">",
    "> ich habe die Gedanken aus unserem Meeting noch einmal ",
    "> sortiert und zusammengeführt.",
    ">",
    ">> Eine ältere Zeile, die ",
    ">> umgebrochen wurde.",
    ">",
    "-- ",
    "Universität Stuttgart - ISTE",
    "Tel +49 711 000"
].join("\r\n");

describe("decodeFlowed", () => {
    it("joins a wrapped line only with the next line at the same quote depth, markers and all", () => {
        expect(decodeFlowed(flowedReply).split("\n")).toEqual([
            "Sollen wir den Weg gehen?",
            "",
            "Viele Grüße",
            "Steffen",
            "",
            "Am 27.08.26 um 02:06 schrieb Weber, Anna:",
            "> Hallo,",
            ">",
            "> ich habe die Gedanken aus unserem Meeting noch einmal sortiert und zusammengeführt.",
            ">",
            "> > Eine ältere Zeile, die umgebrochen wurde.",
            ">",
            "-- ",
            "Universität Stuttgart - ISTE",
            "Tel +49 711 000"
        ]);
    });

    it("drops the space that marked the break when DelSp says so", () => {
        expect(decodeFlowed("Ein langes Wort-\r\nende und ein zwei \r\ndrei", true)).toBe(
            "Ein langes Wort-\nende und ein zweidrei"
        );
    });

    it("takes the stuffing space off, and leaves the text after it alone", () => {
        expect(decodeFlowed(" From here\r\n>  two spaces")).toBe("From here\n>  two spaces");
    });
});

describe("a flowed mail, through mailparser", () => {
    it("arrives quoted line by quote line, and its quote folds with the signature under it", async () => {
        const source = [
            "From: Steffen <steffen@example.org>",
            "To: Anna <anna@example.org>",
            "Subject: Re: Antrag",
            "Message-ID: <flowed-1@example.org>",
            "MIME-Version: 1.0",
            "Content-Type: text/plain; charset=UTF-8; format=flowed",
            "Content-Transfer-Encoding: 8bit",
            "",
            flowedReply,
            ""
        ].join("\r\n");
        // Through `toMessage`, which is what installs the decoder: importing `imap.ts` is the fix.
        const message = toMessage(await simpleParser(Buffer.from(source, "utf8")), 1, "INBOX", true);

        expect(message.markdown).toContain("> ich habe die Gedanken aus unserem Meeting noch einmal sortiert");
        expect(message.markdown).not.toMatch(/einmal > sortiert/);
        const { said, quoted } = splitQuoted(message.markdown);
        expect(said.trim()).toBe("Sollen wir den Weg gehen?\n\nViele Grüße\nSteffen");
        expect(quoted).toMatch(/^Am 27\.08\.26 um 02:06 schrieb Weber, Anna:/);
        expect(quoted).toContain("Universität Stuttgart - ISTE");
    });
});
