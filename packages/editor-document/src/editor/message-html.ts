/**
 * The HTML a plugin writes into an outgoing message, made safe to splice into one.
 *
 * `toMessage` is a plugin's answer to "draw yourself into this mail" (`plugin-api`), and what it
 * answers is spliced into the body of something that is about to leave this instance — a mail, a chat
 * message — where no sandbox and no CSP of ours applies any more. The two shipped implementations
 * escape everything they interpolate: the file plugin writes one `<img src="cid:…">`, the table plugin
 * writes a `<table>` of escaped cells. The contract that says they must was prose only (security
 * review 2026-09-17, L22), and a plugin is a third party — one that builds its fragment by
 * concatenation from a cell somebody typed puts whatever was typed into everybody's inbox.
 *
 * So the fragment is parsed and rebuilt against a list of what a message body needs, which is short:
 * a table, a picture, and the handful of tags that make text look like text. Everything else either
 * loses its tag and keeps its words — an unknown wrapper is nobody's meaning — or goes entirely,
 * which is the four that carry behaviour rather than content.
 *
 * It is here, in `editor-document`, because this is where the splice happens and because a plugin may
 * not import another plugin (§2.5): the mail plugin's own sanitiser reads a *stranger's* mail for a
 * sandboxed frame, which is a different question with a different answer, and a copy of it here would
 * be a second answer to drift from the first.
 */

/** Tags kept as themselves. The table and picture the shipped implementations emit, and plain prose. */
const KEPT = new Set([
    "table",
    "thead",
    "tbody",
    "tfoot",
    "tr",
    "td",
    "th",
    "caption",
    "colgroup",
    "col",
    "img",
    "br",
    "hr",
    "p",
    "div",
    "span",
    "strong",
    "b",
    "em",
    "i",
    "u",
    "s",
    "code",
    "pre",
    "blockquote",
    "ul",
    "ol",
    "li",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6"
]);

/**
 * Tags removed with everything inside them.
 *
 * Everything else that is not {@link KEPT} is *unwrapped* — its children stay — because an unknown tag
 * around a sentence is a sentence. These four are not: their content is a program, a document, a
 * request or a rule, and unwrapping one would paste it into the message as text.
 */
const DROPPED = new Set([
    "script",
    "style",
    "iframe",
    "frame",
    "object",
    "embed",
    "applet",
    "link",
    "meta",
    "base",
    "form",
    "input",
    "button",
    "template",
    "svg",
    "math"
]);

/** Attributes kept on any element that may carry them. Nothing here names a URL or runs anything. */
const KEPT_ATTRIBUTES = new Set([
    "alt",
    "title",
    "width",
    "height",
    "align",
    "valign",
    "colspan",
    "rowspan",
    "span",
    "border",
    "cellpadding",
    "cellspacing",
    "dir",
    "lang"
]);

/**
 * What a picture in a message body may point at.
 *
 * `cid:` is a part travelling with this very message, which is how the file plugin sends a picture
 * that shows in place, and `data:image/` is the picture itself. Both are inside the message. Anything
 * else is a fetch from the reader's client the moment they open it — a tracking pixel, with the
 * sender's own product's name on it — and `src` is dropped rather than the picture, so the recipient
 * sees the alt text where something was meant to be.
 */
function allowedImageSource(value: string): boolean {
    // Control characters first, because `c\nid:` is a URL a browser normalises back into one — the
    // same reason the mail sanitiser strips them before it reads a scheme. Filtered rather than
    // matched with a character class, which a formatter is free to rewrite into literal control
    // characters in the source.
    const normalised = Array.from(value)
        .filter((character) => {
            const code = character.codePointAt(0) ?? 0;
            return code > 0x1f && code !== 0x7f;
        })
        .join("")
        .trim()
        .toLowerCase();
    return normalised.startsWith("cid:") || normalised.startsWith("data:image/");
}

/**
 * The inline style, with anything that fetches or computes taken out.
 *
 * Styles are most of what makes a table look like a table in a mail client, so they are kept — but
 * `url(…)` is a request to whoever wrote the fragment, exactly as an image's `src` is, and the two
 * legacy IE forms are the ones that run code.
 */
function safeStyle(value: string): string {
    return value
        .replace(/url\(\s*[^)]*\)/gi, "none")
        .replace(/expression\s*\(/gi, "")
        .replace(/-moz-binding\s*:/gi, "")
        .replace(/@import/gi, "");
}

/**
 * The fragment, rebuilt from what a message body is allowed to contain.
 *
 * Parsed with `DOMParser` rather than matched with expressions, for the reason every sanitiser in this
 * repository is: the parser decides what the markup *is*, and a regular expression decides what it
 * looks like. Both callers run in the browser.
 */
export function sanitiseMessageFragment(html: string): string {
    if (!html.trim()) {
        return "";
    }
    const parsed = new DOMParser().parseFromString(html, "text/html");

    for (const element of Array.from(parsed.querySelectorAll("*"))) {
        const tag = element.tagName.toLowerCase();
        if (DROPPED.has(tag)) {
            element.remove();
            continue;
        }
        if (!element.isConnected) {
            // Inside something already removed, and its attributes are nobody's business now.
            continue;
        }
        for (const attribute of Array.from(element.attributes)) {
            const name = attribute.name.toLowerCase();
            if (name === "style") {
                element.setAttribute("style", safeStyle(attribute.value));
                continue;
            }
            if (name === "src" && tag === "img" && allowedImageSource(attribute.value)) {
                continue;
            }
            if (KEPT_ATTRIBUTES.has(name)) {
                continue;
            }
            // Everything else, which is every `on*` handler, every other URL-bearing attribute and
            // every namespaced spelling of one.
            element.removeAttribute(attribute.name);
        }
    }

    // Unwrapped after the attribute pass, so that a tag nobody knows cannot smuggle one through by
    // being flattened first. From the inside out, because unwrapping moves children up.
    for (const element of Array.from(parsed.body.querySelectorAll("*")).reverse()) {
        if (!KEPT.has(element.tagName.toLowerCase())) {
            element.replaceWith(...Array.from(element.childNodes));
        }
    }

    return parsed.body.innerHTML;
}
