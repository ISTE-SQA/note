// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { sanitizeHtml } from "../src/lib/sanitize.js";

/**
 * The completion documentation a HyLiMo server sends is read out of the document being edited, so in
 * a product where documents are shared it is written by whoever can edit the diagram. These are the
 * shapes that would otherwise run in the shell's own origin.
 */
describe("the completion documentation sanitizer", () => {
    it("keeps the formatting Markdown produces", () => {
        expect(sanitizeHtml("<p>A <strong>class</strong> with a <code>name</code>.</p>")).toBe(
            "<p>A <strong>class</strong> with a <code>name</code>.</p>"
        );
    });

    it("keeps the classes a highlighted code block needs", () => {
        expect(sanitizeHtml('<pre><code class="hljs"><span class="tok">x</span></code></pre>')).toBe(
            '<pre><code class="hljs"><span class="tok">x</span></code></pre>'
        );
    });

    it("drops every attribute that is not a class", () => {
        expect(sanitizeHtml('<p onclick="steal()" style="position:fixed">hi</p>')).toBe("<p>hi</p>");
    });

    it("drops a script and everything in it", () => {
        // `<script>` is not in the allowlist, so its *children* would normally be kept as text —
        // which for a script element is the code. It has no text children after parsing into an
        // inert document precisely because the parser puts the source in a text node, so this is
        // the case worth pinning: the result must not contain the call.
        expect(sanitizeHtml("<p>a</p><script>steal()</script>")).not.toContain("steal()");
    });

    it("drops an image that would fire on error", () => {
        const clean = sanitizeHtml('<img src="x" onerror="steal()">');
        expect(clean).not.toContain("onerror");
        expect(clean).not.toContain("<img");
    });

    it("keeps the text of an element it removes", () => {
        expect(sanitizeHtml('<a href="https://example.com">the docs</a>')).toBe("the docs");
    });

    it("keeps nesting rather than flattening it", () => {
        expect(sanitizeHtml("<ul><li><em>one</em></li><li>two</li></ul>")).toBe(
            "<ul><li><em>one</em></li><li>two</li></ul>"
        );
    });

    it("survives markup that does not close", () => {
        expect(() => sanitizeHtml("<p><strong>unclosed")).not.toThrow();
    });

    it("does not let an iframe through", () => {
        expect(sanitizeHtml('<iframe src="https://example.com"></iframe>')).toBe("");
    });
});
