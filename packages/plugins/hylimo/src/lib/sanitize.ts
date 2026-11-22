/**
 * The sanitizer `@codemirror/lsp-client` asks for, and why this plugin cannot decline it.
 *
 * Completion documentation arrives from the language server as Markdown, and Markdown may contain
 * raw HTML. In most LSP deployments that is a theoretical risk — the server is a compiler you
 * installed. Here it is not: the documentation a HyLiMo completion carries is read out of **the
 * document's own source**, where a function's docstring is written by whoever can edit the diagram.
 * In a product where documents are shared, "the server is trusted" therefore means "every
 * collaborator is trusted with script execution in the shell's origin", which is not a sentence this
 * platform is allowed to write (Note.md D4).
 *
 * The parse happens in an **inert** document — `DOMParser` produces one with no browsing context, so
 * nothing in it loads, runs or fires — and then the tree is rebuilt from an allowlist rather than
 * scrubbed in place. Rebuilding is the part that matters: a scrub has to think of every attribute
 * that can execute, and a rebuild has to think of the ones that may stay.
 */

/** Elements Markdown can produce that are worth keeping. Everything else contributes its text. */
const allowed = new Set([
    "p",
    "br",
    "hr",
    "code",
    "pre",
    "kbd",
    "samp",
    "strong",
    "b",
    "em",
    "i",
    "u",
    "s",
    "del",
    "ins",
    "sub",
    "sup",
    "span",
    "div",
    "ul",
    "ol",
    "li",
    "dl",
    "dt",
    "dd",
    "blockquote",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "table",
    "thead",
    "tbody",
    "tr",
    "th",
    "td"
]);

/**
 * Elements whose **contents go with them**.
 *
 * The rule for everything else is "drop the tag, keep the text", which is right for a link and wrong
 * for these: the text inside a `<script>` is the program, and inside a `<style>` it is a stylesheet.
 * Neither can execute after this — the output is re-serialized, so it would be a text node — but a
 * tooltip that renders somebody's payload as visible prose is still a tooltip reporting an attack
 * rather than a signature.
 */
const opaque = new Set(["script", "style", "template", "noscript", "iframe", "object", "embed", "title"]);

/**
 * The one attribute that survives.
 *
 * Not a convenience: `marked` puts the highlighter's classes on the spans inside a fenced block, so
 * dropping every attribute would turn every code sample in a tooltip grey. A class name cannot
 * execute, and inside this plugin's shadow root the only sheet it can select from is this plugin's
 * own.
 */
const allowedAttribute = "class";

function rebuild(source: Node, into: Node, document: Document): void {
    for (const child of Array.from(source.childNodes)) {
        if (child.nodeType === Node.TEXT_NODE) {
            into.appendChild(document.createTextNode(child.nodeValue ?? ""));
            continue;
        }
        if (child.nodeType !== Node.ELEMENT_NODE) {
            // Comments, processing instructions, and anything else with no text to contribute.
            continue;
        }
        const element = child as Element;
        const name = element.tagName.toLowerCase();
        if (opaque.has(name)) {
            continue;
        }
        if (!allowed.has(name)) {
            // The element goes, its text stays: a stripped `<a>` should still say what it linked to.
            rebuild(element, into, document);
            continue;
        }
        const copy = document.createElement(name);
        const className = element.getAttribute(allowedAttribute);
        if (className !== null) {
            copy.setAttribute(allowedAttribute, className);
        }
        rebuild(element, copy, document);
        into.appendChild(copy);
    }
}

/** HTML rebuilt from what it is allowed to keep, as a string to render. */
export function sanitizeHtml(html: string): string {
    const parsed = new DOMParser().parseFromString(html, "text/html");
    const clean = parsed.createElement("div");
    rebuild(parsed.body, clean, parsed);
    return clean.innerHTML;
}
