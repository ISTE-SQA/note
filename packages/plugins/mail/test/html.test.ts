// @vitest-environment jsdom
//
// The only suite in the repository that needs a DOM, and it needs one for the reason the code does:
// the sanitiser parses a stranger's markup with `DOMParser` rather than with a regex, because parsing
// into an inert document is the only way to walk it without a browser fetching half of it on the way.
// Testing it against a real parser is the point — a hand-rolled string check would agree with a
// hand-rolled sanitiser and prove nothing.

import { renderableDocument, sanitiseMailHtml, withImages, withInlineParts } from "../src/lib/html";
import { describe, expect, it } from "vitest";

describe("sanitiseMailHtml", () => {
    it("keeps the markup that makes a mail look like itself", () => {
        const { html } = sanitiseMailHtml(
            '<table><tr><td style="padding:8px"><b>Invoice</b> for August</td></tr></table>'
        );
        expect(html).toContain("<table>");
        expect(html).toContain('style="padding:8px"');
        expect(html).toContain("<b>Invoice</b>");
    });

    it("keeps the stylesheets in the head, which is where a newsletter's colours are", () => {
        const { html } = sanitiseMailHtml(
            '<html><head><style>.hero{background:#0b5cad;color:#fff}</style></head><body><div class="hero">Hi</div></body></html>'
        );
        expect(html).toContain(".hero{background:#0b5cad;color:#fff}");
        expect(html).toContain('<div class="hero">Hi</div>');
    });

    it("strips remote urls from a head stylesheet too", () => {
        const { html } = sanitiseMailHtml(
            '<html><head><style>.a{background:url("https://tracker.test/px.png")}</style></head><body>x</body></html>'
        );
        expect(html).not.toContain("tracker.test");
    });

    it("removes scripts, frames and forms outright", () => {
        const { html } = sanitiseMailHtml(
            '<p>hi</p><script>fetch("https://evil.test")</script><iframe src="https://evil.test"></iframe><form action="https://evil.test"><input></form>'
        );
        expect(html).toContain("<p>hi</p>");
        expect(html).not.toContain("script");
        expect(html).not.toContain("iframe");
        expect(html).not.toContain("<form");
    });

    it("removes event handlers, however they are cased", () => {
        const { html } = sanitiseMailHtml('<div OnClick="steal()" onmouseover="steal()">text</div>');
        expect(html).not.toContain("steal()");
        expect(html).toContain("text");
    });

    it("removes javascript: urls but keeps ordinary links", () => {
        const { html } = sanitiseMailHtml('<a href="javascript:steal()">a</a><a href="https://example.test/x">b</a>');
        expect(html).not.toContain("javascript:");
        expect(html).toContain("https://example.test/x");
    });

    it("removes links the operating system would open, and keeps the ones it should", () => {
        // The desktop app hands a clicked link to `shell.openExternal`, which starts far more than a
        // browser (security audit 2026-09-07, M5).
        const { html } = sanitiseMailHtml(
            [
                '<a href="file://share.test/evil.exe">a</a>',
                '<a href="ms-msdt:/id">b</a>',
                '<a href="smb://host/share">c</a>',
                '<a href="mailto:someone@example.test">d</a>',
                '<a href="/inside">e</a>',
                '<a href="#anchor">f</a>'
            ].join("")
        );
        expect(html).not.toContain("file://");
        expect(html).not.toContain("ms-msdt:");
        expect(html).not.toContain("smb:");
        expect(html).toContain("mailto:someone@example.test");
        expect(html).toContain('href="/inside"');
        expect(html).toContain('href="#anchor"');
    });

    it("removes a scheme hidden behind control characters", () => {
        // A browser normalises `java\nscript:` back into one that runs, so the scheme is read after
        // the control characters come out rather than before.
        const { html } = sanitiseMailHtml('<a href="java\nscript:steal()">a</a>');
        expect(html).not.toContain("steal()");
    });

    it("opens links away from the reader, without a referrer", () => {
        const { html } = sanitiseMailHtml('<a href="https://example.test/x">b</a>');
        expect(html).toContain('target="_blank"');
        expect(html).toContain('rel="noreferrer noopener"');
    });

    it("reads xlink:href by the same rule as href, and rewrites an SVG anchor too", () => {
        const { html } = sanitiseMailHtml(
            [
                '<svg><a xlink:href="javascript:steal()"><text>a</text></a></svg>',
                '<svg><a xlink:href="https://example.test/x"><text>b</text></a></svg>'
            ].join("")
        );
        expect(html).not.toContain("javascript:");
        expect(html).toContain("https://example.test/x");
        expect(html).toContain('target="_blank"');
        expect(html).toContain('rel="noreferrer noopener"');
    });

    it("removes a srcset, which would fetch the picture its src was held back for", () => {
        const { html } = sanitiseMailHtml(
            '<img src="https://tracker.test/p.gif" srcset="https://tracker.test/p2.gif 2x">'
        );
        expect(html).not.toContain("srcset");
        expect(html).not.toContain("p2.gif");
    });

    it("takes the source off remote media, which a mail fetches as readily as an image", () => {
        const { html } = sanitiseMailHtml(
            [
                '<video src="https://tracker.test/v.mp4" poster="https://tracker.test/p.jpg"></video>',
                '<audio><source src="https://tracker.test/a.mp3"></audio>',
                '<video><track src="https://tracker.test/s.vtt"></video>'
            ].join("")
        );
        expect(html).not.toContain("tracker.test");
        expect(html).toContain("<video");
    });

    it("holds back remote images and reports them", () => {
        const { html, blocked } = sanitiseMailHtml(
            '<img src="https://tracker.test/pixel.gif"><img src="cid:logo@mail"><img src="data:image/gif;base64,AAA">'
        );
        expect(blocked).toEqual(["https://tracker.test/pixel.gif"]);

        // Asserted on the parsed elements rather than on the markup, because the substring
        // `src="https://…"` is also the tail of `data-note-blocked-src="https://…"` — a text search
        // here passes whichever attribute the url ended up in, which is the one thing being tested.
        const images = [...new DOMParser().parseFromString(html, "text/html").querySelectorAll("img")];
        expect(images[0].getAttribute("src")).toMatch(/^data:image\/gif/);
        expect(images[0].getAttribute("data-note-blocked-src")).toBe("https://tracker.test/pixel.gif");
        // The mail's own attachment and an already-inline image are not remote and are left alone.
        expect(images[1].getAttribute("src")).toBe("cid:logo@mail");
        expect(images[2].getAttribute("src")).toBe("data:image/gif;base64,AAA");
    });

    it("treats a protocol-relative image as remote", () => {
        const { blocked } = sanitiseMailHtml('<img src="//tracker.test/pixel.gif">');
        expect(blocked).toEqual(["https://tracker.test/pixel.gif"]);
    });

    it("reports each blocked url once, however often it appears", () => {
        const { blocked } = sanitiseMailHtml(
            '<img src="https://tracker.test/p.gif"><img src="https://tracker.test/p.gif">'
        );
        expect(blocked).toEqual(["https://tracker.test/p.gif"]);
    });

    it("strips remote urls out of styles, where a mail hides its other pixel", () => {
        const { html } = sanitiseMailHtml(
            '<style>.a{background:url("https://tracker.test/bg.png")}</style><div style="background:url(https://tracker.test/b.png)">x</div>'
        );
        expect(html).not.toContain("tracker.test");
    });

    it("keeps a data: url in a style, which fetches nothing", () => {
        const { html } = sanitiseMailHtml('<div style="background:url(data:image/gif;base64,AAA)">x</div>');
        expect(html).toContain("data:image/gif;base64,AAA");
    });
});

describe("withImages", () => {
    it("substitutes the images that were fetched and leaves the rest blocked", () => {
        const { html } = sanitiseMailHtml('<img src="https://a.test/1.png"><img src="https://b.test/2.png">');
        const restored = withImages(html, new Map([["https://a.test/1.png", "data:image/png;base64,ZZZ"]]));
        expect(restored).toContain('src="data:image/png;base64,ZZZ"');
        expect(restored).toContain('data-note-blocked-src="https://b.test/2.png"');
        expect(restored).not.toContain('data-note-blocked-src="https://a.test/1.png"');
    });
});

describe("putting a mail's pictures back", () => {
    // A `<style>` at the start of the markup is a head element to the parser, so a step that parses
    // the mail again and hands back only the body loses the sender's stylesheet.
    const mail = sanitiseMailHtml(
        '<html><head><style>p.MsoNormal{color:#1F1F1F}</style></head><body><p class="MsoNormal">Hi' +
            '<img src="cid:logo"><img src="https://a.test/1.png"></p></body></html>'
    ).html;

    it("keeps the stylesheet when the inline parts arrive", () => {
        const restored = withInlineParts(mail, new Map([["logo", "data:image/png;base64,AA"]]));
        expect(restored).toContain("p.MsoNormal{color:#1F1F1F}");
        expect(restored).toContain('src="data:image/png;base64,AA"');
    });

    it("keeps the stylesheet when remote images are loaded", () => {
        const restored = withImages(mail, new Map([["https://a.test/1.png", "data:image/png;base64,ZZZ"]]));
        expect(restored).toContain("p.MsoNormal{color:#1F1F1F}");
    });
});

describe("renderableDocument", () => {
    it("carries a content security policy that forbids everything but inline images and styles", () => {
        const document = renderableDocument("<p>hi</p>", { foreground: "#111", background: "#fff", dark: false });
        expect(document).toContain("default-src 'none'");
        expect(document).toContain("img-src data:");
        // Stated rather than left to `default-src`, because the frame is allowed `allow-same-origin`
        // so that its height can be measured. Nothing in there can run a script — the sandbox has no
        // `allow-scripts` — and this says so a second time, in the document itself.
        expect(document).toContain("script-src 'none'");
        expect(document).toContain("<p>hi</p>");
    });

    it("follows the reader's theme", () => {
        const dark = renderableDocument("", { foreground: "#eee", background: "#111", dark: true });
        expect(dark).toContain("color-scheme: dark");
    });
});
