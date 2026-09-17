// @vitest-environment jsdom
import { sanitiseMessageFragment } from "../src/editor/message-html";
import { describe, expect, it } from "vitest";

/**
 * What a plugin's `toMessage` may put into an outgoing mail (security review 2026-09-17, L22).
 *
 * The two shipped implementations escape what they interpolate; the contract that says they must was
 * prose. These are the properties the splice now holds whoever wrote the fragment: the table and the
 * picture arrive as they were written, and everything that would run, fetch or impersonate does not.
 */

describe("sanitiseMessageFragment", () => {
    it("keeps the picture the file plugin writes", () => {
        const html = '<img src="cid:019ff@note" alt="Screenshot.png" width="600" style="max-width:100%;height:auto">';
        expect(sanitiseMessageFragment(html)).toBe(html);
    });

    it("keeps the table the table plugin writes, styles and all", () => {
        // `gridToHtml`'s own output, copied rather than imported: a plugin is not editor-document's
        // to depend on, and what this holds is the shape a message body has to carry through.
        const written =
            '<table style="border-collapse:collapse;margin:8px 0"><colgroup><col style="width:50%"><col></colgroup>' +
            '<thead><tr><th style="border:1px solid #d0d7de;padding:4px 8px;vertical-align:top;text-align:left;' +
            'font-weight:600;background:#f6f8fa">Item</th><th style="border:1px solid #d0d7de;padding:4px 8px;' +
            'vertical-align:top;text-align:right;font-weight:600;background:#f6f8fa">Cost</th></tr></thead>' +
            '<tbody><tr><td style="border:1px solid #d0d7de;padding:4px 8px;vertical-align:top;text-align:left">' +
            'A line<br>and another</td><td style="border:1px solid #d0d7de;padding:4px 8px;vertical-align:top;' +
            'text-align:right">3</td></tr></tbody></table>';
        const sanitised = sanitiseMessageFragment(written);
        expect(sanitised).toBe(written);
    });

    it("removes an event handler and a script, and keeps the words around them", () => {
        const sanitised = sanitiseMessageFragment(
            '<p onclick="steal()">Hello<script>steal()</script></p><img src="cid:a" onerror="steal()">'
        );
        expect(sanitised).not.toContain("onclick");
        expect(sanitised).not.toContain("onerror");
        expect(sanitised).not.toContain("steal");
        expect(sanitised).toContain("Hello");
        expect(sanitised).toContain('src="cid:a"');
    });

    it("refuses a picture that would be fetched from somewhere when the mail is opened", () => {
        const sanitised = sanitiseMessageFragment('<img src="https://tracker.test/p.gif" alt="a">');
        expect(sanitised).not.toContain("tracker.test");
        expect(sanitised).toContain('alt="a"');
    });

    it("keeps a data: picture, which travels with the message", () => {
        const sanitised = sanitiseMessageFragment('<img src="data:image/png;base64,AAAA">');
        expect(sanitised).toContain("data:image/png");
    });

    it("takes url() out of a style, and the frames and forms out of the fragment", () => {
        const sanitised = sanitiseMessageFragment(
            [
                '<td style="background:url(https://tracker.test/p.gif)">x</td>',
                '<iframe src="https://elsewhere.test"></iframe>',
                '<form action="https://elsewhere.test"><input name="password"></form>',
                '<link rel="stylesheet" href="https://elsewhere.test/x.css">',
                '<meta http-equiv="refresh" content="0;url=https://elsewhere.test">'
            ].join("")
        );
        expect(sanitised).not.toContain("tracker.test");
        expect(sanitised).not.toContain("elsewhere.test");
        expect(sanitised).not.toContain("<iframe");
        expect(sanitised).not.toContain("<form");
        expect(sanitised).toContain("x");
    });

    it("unwraps a tag it does not know rather than losing what it held", () => {
        expect(sanitiseMessageFragment("<marquee>Still a sentence</marquee>")).toBe("Still a sentence");
        expect(sanitiseMessageFragment('<a href="https://elsewhere.test">A link</a>')).toBe("A link");
    });

    it("answers nothing for nothing", () => {
        expect(sanitiseMessageFragment("")).toBe("");
        expect(sanitiseMessageFragment("   ")).toBe("");
    });
});
