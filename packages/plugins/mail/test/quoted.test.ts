// @vitest-environment jsdom
//
// The HTML half of this parses a stranger's markup with `DOMParser`, for the same reason `html.test.ts`
// does: what has to be right is where the *parser* puts things, and a string check would agree with a
// string implementation and prove nothing. The cases below are the markup the four clients that send
// most of the world's mail actually emit.

import { astToHtml, toAst } from "@note/editor-model";
import { quote } from "../src/lib/compose";
import { foldQuotedHtml, splitQuoted } from "../src/lib/quoted";
import { describe, expect, it } from "vitest";

/** The body of a folded document, so a test can ask what is in the wrapper and what is above it. */
function bodyOf(html: string): HTMLElement {
    return new DOMParser().parseFromString(html, "text/html").body;
}

/** What the reader sees: everything the fold did not hide, and not the control that unhides it. */
function shown(html: string): string {
    const body = bodyOf(html);
    for (const hidden of body.querySelectorAll("[data-note-quoted], [data-note-quote-toggle]")) {
        hidden.remove();
    }
    return (body.textContent ?? "").replace(/\s+/g, " ").trim();
}

/** What is behind the control. */
function folded(html: string): string {
    const body = bodyOf(html);
    return Array.from(body.querySelectorAll("[data-note-quoted]"))
        .map((element) => element.textContent ?? "")
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
}

describe("foldQuotedHtml", () => {
    it("folds a Gmail reply's quote and leaves the answer", () => {
        const result = foldQuotedHtml(
            '<div dir="ltr">Thursday works for me.</div>' +
                '<div class="gmail_quote"><div dir="ltr" class="gmail_attr">On Tue, 3 Jun 2026 at 10:02, Bob ' +
                '&lt;bob@note.test&gt; wrote:<br></div><blockquote class="gmail_quote"><div dir="ltr">Could we ' +
                "move the review to Thursday?</div></blockquote></div>"
        );
        expect(result.quoted).toBe(true);
        expect(shown(result.html)).toBe("Thursday works for me.");
        expect(folded(result.html)).toContain("Could we move the review to Thursday?");
        // The sentence that introduces the quote belongs to the quote, not to the answer.
        expect(folded(result.html)).toContain("wrote:");
    });

    it("folds Thunderbird's attribution together with the blockquote it introduces", () => {
        const result = foldQuotedHtml(
            "<p>No objection.</p>" +
                '<div class="moz-cite-prefix">Am 03.06.26 um 10:02 schrieb Bob:</div>' +
                '<blockquote type="cite"><p>Ich würde den Termin gern verschieben.</p></blockquote>'
        );
        expect(shown(result.html)).toBe("No objection.");
        expect(folded(result.html)).toContain("schrieb Bob:");
        expect(folded(result.html)).toContain("verschieben");
    });

    it("folds an Outlook reply from its own marker, rule and header block", () => {
        const result = foldQuotedHtml(
            '<div class="WordSection1"><p>Approved.</p></div>' +
                '<div id="appendonsend"></div><hr>' +
                '<div id="divRplyFwdMsg"><b>From:</b> Bob &lt;bob@note.test&gt;<br><b>Sent:</b> 3 June 2026 10:02' +
                "<br><b>Subject:</b> Budget</div><br><div><p>Can you approve the budget?</p></div>"
        );
        expect(shown(result.html)).toBe("Approved.");
        expect(folded(result.html)).toContain("Can you approve the budget?");
    });

    it("folds a bare trailing blockquote, which is what a client that writes no attribution leaves", () => {
        // The shape `scripts/seed-mail.mjs` sends, and what this plugin's own thread seeds look like.
        const result = foldQuotedHtml(
            "<p>Agreed, with one condition: the render service stays the only thing that owns a browser.</p>" +
                '<blockquote style="border-left:2px solid #ccc"><p>The current one renders each container ' +
                "separately.</p></blockquote>"
        );
        expect(result.quoted).toBe(true);
        expect(shown(result.html)).toBe(
            "Agreed, with one condition: the render service stays the only thing that owns a browser."
        );
        expect(folded(result.html)).toContain("renders each container separately");
    });

    it("leaves a quotation that is not a reply's trail alone", () => {
        // A blockquote in the middle of an article is somebody being quoted, and everything after it is
        // the article. Folding from there would hide the half of a newsletter nobody quoted.
        const result = foldQuotedHtml(
            "<p>She opened with this:</p><blockquote><p>Nothing is as permanent as a temporary fix.</p>" +
                "</blockquote><p>Which is the whole of the talk, really.</p>"
        );
        expect(result.quoted).toBe(false);
        expect(result.html).not.toContain("data-note-quoted");
    });

    it("leaves a mail that is nothing but a quote alone", () => {
        const result = foldQuotedHtml('<blockquote type="cite"><p>The invoice is attached.</p></blockquote>');
        expect(result.quoted).toBe(false);
        expect(result.html).not.toContain("data-note-quoted");
    });

    it("hides the trail with `hidden`, which is also what takes it out of Ctrl+F", () => {
        const result = foldQuotedHtml(
            "<p>Yes.</p><p>On Tue, Bob wrote:</p><blockquote><p>Shall we say 12:30?</p></blockquote>"
        );
        const wrapper = bodyOf(result.html).querySelector("[data-note-quoted]");
        expect(wrapper?.hasAttribute("hidden")).toBe(true);
    });

    it("leaves a control where the quote starts, ahead of what it folded", () => {
        const result = foldQuotedHtml(
            "<p>Yes.</p><p>On Tue, Bob wrote:</p><blockquote><p>Shall we say 12:30?</p></blockquote>"
        );
        const toggle = bodyOf(result.html).querySelector("[data-note-quote-toggle]");
        expect(toggle?.tagName).toBe("BUTTON");
        expect(toggle?.getAttribute("aria-expanded")).toBe("false");
        expect(toggle?.nextElementSibling?.hasAttribute("data-note-quoted")).toBe(true);
    });

    it("keeps the sender's stylesheets, which travel in the body here", () => {
        const result = foldQuotedHtml(
            "<style>.a{color:red}</style><p>Yes.</p><p>On Tue, Bob wrote:</p><blockquote><p>12:30?</p></blockquote>"
        );
        expect(result.html).toContain(".a{color:red}");
    });

    it("folds what follows the quote's own level, not only the quote", () => {
        // Outlook's original body is a *sibling* of the header block, not inside it: a fold that stopped
        // at the marker's own subtree would hide the header and leave the mail under it.
        const result = foldQuotedHtml(
            "<div><p>Approved.</p><p>-----Original Message-----</p></div><div><p>Can you approve it?</p></div>"
        );
        expect(shown(result.html)).toBe("Approved.");
        expect(folded(result.html)).toContain("Can you approve it?");
    });

    it("wraps with a span inside a paragraph, where the parser would move a div", () => {
        // The attribution shares its paragraph with the answer, so the fold starts *inside* the `<p>`
        // rather than taking the whole of it — which is the one case the wrapper's tag matters in.
        const result = foldQuotedHtml(
            "<p>Yes. <span>On Tue, Bob wrote:</span></p><blockquote><p>Shall we say 12:30?</p></blockquote>"
        );
        // Re-parsed, because that is what the frame does with this string: a `<div>` opened inside a
        // `<p>` closes it, which would take the wrapper out from around what it folds.
        const wrapper = bodyOf(result.html).querySelector("p [data-note-quoted]");
        expect(wrapper?.tagName).toBe("SPAN");
        expect(shown(result.html)).toBe("Yes.");
    });

    it("keeps the lines of a message written as text between the rule's `<br>`s", () => {
        // Outlook's web client, from a real mailbox: the message is text nodes with `<br>`s between
        // them, and the rule and the header block are siblings of those lines inside one `<div>`.
        // Walking back over *elements* from the header block stepped onto the `<br>`s and straight
        // past the lines in between — every one of them wordless, none of them the message — so the
        // fold started at the first `<br>` of the mail and hid the reply behind "Hallo Niklas,•••".
        const result = foldQuotedHtml(
            '<div id="divtagdefaultwrapper" dir="ltr">Hallo Niklas,<br>\n<br>\n' +
                "das passt sehr gut. In welchem Raum treffen wir uns dann?<br>\n<br>\n" +
                "Viele Grüße<br>\nBob\n" +
                '<hr tabindex="-1" style="display:inline-block; width:98%">\n' +
                '<div id="divRplyFwdMsg" dir="ltr"><font face="Calibri, sans-serif"><b>Von:</b> Alice<br>\n' +
                "<b>Gesendet:</b> Samstag, 19. September 2026 16:39:14<br>\n" +
                "<b>An:</b> Bob<br>\n" +
                "<b>Betreff:</b> Re: Mittagessen</font>\n<div>&nbsp;</div>\n</div>\n" +
                "<div><p>Hi,</p><p>wie wäre Dienstag 11 an der Uni?</p></div></div>"
        );

        expect(result.quoted).toBe(true);
        expect(shown(result.html)).toBe(
            "Hallo Niklas, das passt sehr gut. In welchem Raum treffen wir uns dann? Viele Grüße Bob"
        );
        expect(folded(result.html)).toContain("Von: Alice");
        expect(folded(result.html)).toContain("wie wäre Dienstag 11 an der Uni?");
    });
});

/**
 * The same three shapes with every client-specific hook taken out of them — no `gmail_quote`, no
 * `moz-cite-prefix`, no `divRplyFwdMsg` — so that what folds them is the general rules alone.
 *
 * This suite is the answer to "how much of this is a list of other people's class names?". The list is
 * a shortcut; these are the mechanism, and when the shortcut was written first the mechanism was
 * quietly broken in two places (a trailing `<br>` after "wrote:", and German word order).
 */
describe("foldQuotedHtml without any client's own markup", () => {
    // Exchange's plain-text-to-HTML conversion: one `<div class="PlainText">`, a `<br>` and a source
    // newline after every line, and the quote as `&gt; ` text — its attribution and headers inside it.
    const plainText = (quote: string[]) =>
        '<div class="BodyFragment"><div class="PlainText"><br>\n' +
        "If you want I also have the hi-res version. <br>\n—<br>\nBen<br>\nGERMANY<br>\n<br>\n" +
        quote.map((line) => `${line}<br>\n`).join("") +
        "<br>\n</div></div>";

    it("folds a quote converted from plain text, from its quoted attribution", () => {
        const result = foldQuotedHtml(
            plainText([
                "&gt; On 24. Sep 2026, at 11:05, Krieger, Niklas &lt;niklas@note.test&gt; wrote:",
                "&gt; <br>\n&gt; see the board",
                "&gt; From: Krieger, Niklas",
                "&gt; Sent: Wednesday, September 23, 2026 12:29:37 PM",
                "&gt; To: Ben",
                "&gt; Subject: Re: Retreat",
                "&gt; &gt; A long line the converter wrapped in the\nsource, which is still one quoted line."
            ])
        );
        expect(result.quoted).toBe(true);
        expect(shown(result.html)).toBe("If you want I also have the hi-res version. — Ben GERMANY");
        expect(folded(result.html).startsWith("> On 24. Sep 2026")).toBe(true);
    });

    it("folds a quote converted from plain text that has no header block in it", () => {
        const result = foldQuotedHtml(
            plainText(["&gt; On 24. Sep 2026, at 11:05, Niklas wrote:", "&gt; see the board"])
        );
        expect(result.quoted).toBe(true);
        expect(shown(result.html)).toBe("If you want I also have the hi-res version. — Ben GERMANY");
    });

    it("keeps an Outlook fold at its header block when the original under it quotes with >", () => {
        const result = foldQuotedHtml(
            "<div>Best, Anna</div>" +
                '<div id="mail-editor-reference-message-container"><hr>' +
                '<div id="divRplyFwdMsg"><b>From:</b> Ben<br><b>Sent:</b> Monday<br><b>To:</b> Anna<br><b>Subject:</b> Re: Retreat</div>' +
                "Hallo Anna,<br>\nwir machen uns Gedanken.<br>\nBen<br>\n&gt; On 5. Aug 2026, at 10:21, Anna wrote:<br>\n&gt; Themen?<br>\n</div>"
        );
        expect(shown(result.html)).toBe("Best, Anna");
        expect(folded(result.html)).toContain("wir machen uns Gedanken.");
    });

    it("folds on an attribution that ends in a line break, as Gmail writes it", () => {
        const result = foldQuotedHtml(
            "<div>Thursday works for me.</div>" +
                "<div><div>On Tue, 3 Jun 2026 at 10:02, Bob Fischer &lt;bob@note.test&gt; wrote:<br></div>" +
                "<blockquote><div>Could we move the review to Thursday?</div></blockquote></div>"
        );
        expect(result.quoted).toBe(true);
        expect(shown(result.html)).toBe("Thursday works for me.");
        expect(folded(result.html)).toContain("wrote:");
    });

    it("takes the rule above an Outlook header block with the quote under it", () => {
        // The same mail as the one above with `#divRplyFwdMsg` on it, with the id taken off: the
        // header block is still found, and the rule the client drew above its wrapper has to fold
        // with it — a line across the message with a button under it reads as a fold that failed.
        const result = foldQuotedHtml(
            '<div dir="ltr">Hallo Niklas,<br><br>das passt sehr gut.<br><br>Viele Grüße<br>Bob' +
                '<hr tabindex="-1" style="display:inline-block; width:98%">' +
                '<div dir="ltr"><font face="Calibri"><b>Von:</b> Alice<br><b>Gesendet:</b> Samstag<br>' +
                "<b>An:</b> Bob<br><b>Betreff:</b> Re: Mittagessen</font></div>" +
                "<div><p>wie wäre Dienstag 11?</p></div></div>"
        );

        // No spaces: a `<br>` is a line break and not whitespace, so the lines run together here.
        expect(shown(result.html)).toBe("Hallo Niklas,das passt sehr gut.Viele GrüßeBob");
        const visible = bodyOf(result.html);
        for (const hidden of visible.querySelectorAll("[data-note-quoted]")) {
            hidden.remove();
        }
        expect(visible.querySelector("hr")).toBeNull();
        expect(folded(result.html)).toContain("Von: Alice");
    });

    it("folds a German attribution, where the name comes after the verb", () => {
        const result = foldQuotedHtml(
            "<p>Kein Einwand.</p><div>Am 03.06.26 um 10:02 schrieb Bob Fischer:</div>" +
                "<blockquote><p>Ich würde den Termin gern verschieben.</p></blockquote>"
        );
        expect(shown(result.html)).toBe("Kein Einwand.");
        expect(folded(result.html)).toContain("schrieb Bob Fischer:");
    });

    it("folds a French one, and one that opens with a bare date", () => {
        for (const attribution of [
            "Le 3 juin 2026 à 10:02, Bob a écrit :",
            "2026-06-03 10:02, Bob Fischer a écrit :"
        ]) {
            const result = foldQuotedHtml(
                `<p>D'accord.</p><div>${attribution}</div><blockquote><p>Jeudi ?</p></blockquote>`
            );
            expect(shown(result.html), attribution).toBe("D'accord.");
        }
    });

    it("folds an Outlook reply by its header block, with no id to go on", () => {
        // An Outlook reply has no `blockquote` anywhere in it — the original is plain divs under the
        // headers — so this rule is the only structural thing there is to find.
        const result = foldQuotedHtml(
            "<div><p>Approved.</p></div><div><b>From:</b> Bob &lt;bob@note.test&gt;<br>" +
                "<b>Sent:</b> 03 June 2026 10:02<br><b>To:</b> Alice<br><b>Subject:</b> Budget</div>" +
                "<div><p>Can you approve the budget?</p></div>"
        );
        expect(result.quoted).toBe(true);
        expect(shown(result.html)).toBe("Approved.");
        expect(folded(result.html)).toContain("Can you approve the budget?");
    });

    it("folds only the last line of a reply whose attribution shares a div with it", () => {
        // Apple Mail, iOS Mail and every "one box" web client write a reply as one element with
        // `<br>`s between its lines, so there is no deeper element for the walk to find. Taking the
        // element whole hid the message: "Hallo Niklas,•••" with the answer behind the control.
        const result = foldQuotedHtml(
            "<div>Hallo Niklas,</div>" +
                "<div>das passt sehr gut. In welchem Raum treffen wir uns dann?<br><br>Viele Gr&uuml;&szlig;e<br>Max" +
                "<br><br>Am 18.09.2026 um 09:12 schrieb Niklas:</div>" +
                '<blockquote type="cite"><div>Wollen wir uns Donnerstag treffen?</div></blockquote>'
        );
        expect(result.quoted).toBe(true);
        expect(shown(result.html)).toBe(
            "Hallo Niklas,das passt sehr gut. In welchem Raum treffen wir uns dann?Viele GrüßeMax"
        );
        expect(folded(result.html)).toContain("schrieb Niklas:");
        expect(folded(result.html)).toContain("Wollen wir uns Donnerstag treffen?");
    });

    it("folds a reply whose greeting, answer and attribution are all one element", () => {
        const result = foldQuotedHtml(
            '<div dir="ltr">Hallo Niklas,<br><br>das passt sehr gut.<br><br>' +
                "On Fri, 18 Sep 2026 at 09:12, Niklas &lt;niklas@note.test&gt; wrote:<br></div>" +
                "<blockquote><div>Wollen wir uns Donnerstag treffen?</div></blockquote>"
        );
        expect(result.quoted).toBe(true);
        expect(shown(result.html)).toBe("Hallo Niklas,das passt sehr gut.");
        expect(folded(result.html)).toContain("wrote:");
    });

    it("keeps the quote's own markup when it is cut out of the element it shared", () => {
        const result = foldQuotedHtml(
            '<div dir="rtl" id="body" style="color:#123456">Hallo,<br><br>ja.<br><br>' +
                "Am 18.09.2026 um 09:12 schrieb Niklas:</div><blockquote><p>Frage?</p></blockquote>"
        );
        const wrapped = bodyOf(result.html).querySelector("[data-note-quoted] > div");
        expect(wrapped?.getAttribute("dir")).toBe("rtl");
        expect(wrapped?.getAttribute("style")).toBe("color:#123456");
        // Two elements answering to one id is a document the sender's stylesheet cannot be read against.
        expect(bodyOf(result.html).querySelectorAll("#body")).toHaveLength(1);
    });

    it("folds an Outlook header block out of the element it shares with a signature", () => {
        const result = foldQuotedHtml(
            '<div class="WordSection1">Hallo Niklas,<br><br>passt.<br><br>Viele Gr&uuml;&szlig;e<br>Max<br><br>' +
                "<b>Von:</b> Niklas &lt;niklas@note.test&gt;<br><b>Gesendet:</b> Freitag, 18. September 2026 09:12" +
                "<br><b>An:</b> Max<br><b>Betreff:</b> Termin</div><div>Wollen wir uns Donnerstag treffen?</div>"
        );
        expect(result.quoted).toBe(true);
        expect(shown(result.html)).toBe("Hallo Niklas,passt.Viele GrüßeMax");
        expect(folded(result.html)).toContain("Betreff:");
        expect(folded(result.html)).toContain("Wollen wir uns Donnerstag treffen?");
    });

    it("does not take a mail that merely mentions a subject line for a quoted original", () => {
        const result = foldQuotedHtml(
            "<p>The bounce says:</p><p>Subject: Budget for the offsite</p><p>Could you resend it?</p>"
        );
        expect(result.quoted).toBe(false);
    });
});

describe("splitQuoted", () => {
    it("folds an Outlook reply from its separator, over the unquoted original under it", () => {
        const { said, quoted } = splitQuoted(
            [
                "Dann lass uns das doch gemeinsam machen!",
                "",
                "MfG Anna",
                "",
                "Visit us online:",
                "",
                "\u00a0",
                "",
                "-----Ursprüngliche Nachricht-----",
                "Von: Steffen Maier <steffen@example.test> ",
                "Gesendet: Mittwoch, 23. September 2026 06:54",
                "An: Weber, Anna <anna@example.test>",
                "Betreff: Re: Kurzes Update",
                "",
                "Sollen wir den Weg gehen?",
                "",
                "Am 27.08.26 um 02:06 schrieb Weber, Anna:",
                "> Hallo,",
                "",
                "--",
                "Universität Stuttgart"
            ].join("\n")
        );
        expect(said).toBe("Dann lass uns das doch gemeinsam machen!\n\nMfG Anna\n\nVisit us online:");
        expect(quoted.startsWith("-----Ursprüngliche Nachricht-----")).toBe(true);
        expect(quoted).toContain("Sollen wir den Weg gehen?");
    });

    it("folds an Outlook header block that has only a rule over it", () => {
        const { said, quoted } = splitQuoted(
            [
                "Sounds good.",
                "",
                "________________________________",
                "From: Bob <bob@note.test>",
                "Sent: Tuesday",
                "To: Alice",
                "Subject: Lunch",
                "",
                "12:30?"
            ].join("\n")
        );
        expect(said).toBe("Sounds good.");
        expect(quoted.startsWith("________________________________\nFrom: Bob")).toBe(true);
    });

    it("does not take a lone From: line in the text for a header block", () => {
        const body = "Kurz:\n\nVon: Anna kam nichts.\nAlles gut.";
        expect(splitQuoted(body)).toEqual({ said: body, quoted: "" });
    });

    it("folds a quote that has the writer's signature under it", () => {
        const { said, quoted } = splitQuoted(
            "Sollen wir den Weg gehen?\n\nViele Grüße\nSteffen\n\nAm 27.08.26 um 02:06 schrieb Weber, Anna:\n> Hallo,\n>\n> wie wäre es?\n>\n-- \nUniversität Stuttgart\nTel +49 711 000"
        );
        expect(said.trim()).toBe("Sollen wir den Weg gehen?\n\nViele Grüße\nSteffen");
        expect(quoted.startsWith("Am 27.08.26 um 02:06 schrieb Weber, Anna:")).toBe(true);
        expect(quoted.endsWith("Tel +49 711 000")).toBe(true);
    });

    it("leaves a mail alone when what is under the quote is an answer rather than a signature", () => {
        const body = "Oben.\n\nAm 27.08.26 um 02:06 schrieb Anna:\n> Frage?\n\nAntwort darunter.";
        expect(splitQuoted(body)).toEqual({ said: body, quoted: "" });
    });

    it("splits a plain-text reply at its attribution line", () => {
        const { said, quoted } = splitQuoted(
            [
                "Yes, that works for me.",
                "",
                "On Tuesday, Bob wrote:",
                "> Shall we say 12:30 at the usual?",
                "> Bob"
            ].join("\n")
        );
        expect(said.trim()).toBe("Yes, that works for me.");
        expect(quoted).toContain("On Tuesday, Bob wrote:");
        expect(quoted).toContain("12:30");
    });

    it("splits what this plugin's own forward writes", () => {
        // `compose.ts` writes a rule, a header block and then the body behind `>`.
        const { said, quoted } = splitQuoted(
            [
                "Passing this on.",
                "",
                "---",
                "",
                "**From:** Bob Fischer <bob@note.test>",
                "**Subject:** Budget",
                "",
                "> Can you approve the budget?",
                ""
            ].join("\n")
        );
        expect(said.trim()).toBe("Passing this on.");
        expect(quoted).toContain("**From:**");
        expect(quoted).toContain("Can you approve the budget?");
    });

    it("keeps an answer written between the quoted lines", () => {
        // Inline replies are a real style, and the lines in between are the message. Only the tail that
        // nothing follows is the conversation.
        const { said, quoted } = splitQuoted(
            ["> Shall we say 12:30?", "", "Yes.", "", "> And the room?", "", "The small one.", "", "> Bob"].join("\n")
        );
        expect(said).toContain("Yes.");
        expect(said).toContain("The small one.");
        expect(said).toContain("> And the room?");
        expect(quoted.trim()).toBe("> Bob");
    });

    it("leaves a message with no quote whole", () => {
        const { said, quoted } = splitQuoted("Just the one line.");
        expect(said).toBe("Just the one line.");
        expect(quoted).toBe("");
    });

    it("leaves a message that is nothing but quotes whole", () => {
        const body = ["> Shall we say 12:30?", "> Bob"].join("\n");
        expect(splitQuoted(body)).toEqual({ said: body, quoted: "" });
    });

    it("takes an attribution a client wrapped over two lines with the quote", () => {
        const { said, quoted } = splitQuoted(
            [
                "Works for me.",
                "",
                "On Tue, 3 Jun 2026 at 10:02, Bob Fischer",
                "<bob@note.test> wrote:",
                "> Shall we say 12:30?"
            ].join("\n")
        );
        expect(said.trim()).toBe("Works for me.");
        expect(quoted).toContain("On Tue, 3 Jun 2026");
    });
});

describe("a reply this plugin sent, read back from Sent", () => {
    // The shape `quotedTrail` puts under a reply at the send, rendered the way the send renders it.
    const markdown = [
        "Thursday works.",
        quote(
            {
                uid: 1,
                messageId: "<a@note.test>",
                threadKey: "<a@note.test>",
                from: "bob@note.test",
                fromName: "Bob",
                to: ["alice@note.test"],
                cc: [],
                date: "2026-09-30T10:00:00.000Z",
                seen: true,
                hasAttachments: false,
                preview: ""
            },
            "Lunch",
            "Thursday at 12?"
        )
    ].join("\n");

    it("folds the header block and the quote, and leaves the answer", () => {
        const folded = foldQuotedHtml(`<html><body>${astToHtml(toAst(markdown))}</body></html>`);
        expect(folded.quoted).toBe(true);
        const body = new DOMParser().parseFromString(folded.html, "text/html").body;
        const toggle = body.querySelector("[data-note-quote-toggle]");
        const visible = body.innerHTML.slice(0, body.innerHTML.indexOf(toggle!.outerHTML));
        expect(visible).toContain("Thursday works.");
        expect(visible).not.toContain("From:");
    });

    it("splits the text part the same way", () => {
        const split = splitQuoted(markdown);
        expect(split.said.trim()).toBe("Thursday works.");
        expect(split.quoted).toContain("**From:** Bob");
    });
});
