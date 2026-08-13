/**
 * A sender's HTML, made safe to look at.
 *
 * ## Why the mail is drawn twice at all
 *
 * Everything else in this plugin works from the markdown the service converted the mail into, and
 * that stays true: the markdown is what the platform stores, indexes, projects and lets the agent
 * read (`imap.ts`). But a converted mail is not the mail. An invoice laid out in a table, a newsletter,
 * a signature with a logo in it — turndown reduces all of them to a column of text, which is the right
 * thing for search and the wrong thing for reading. So the original is kept beside the markdown and
 * this is what draws it.
 *
 * ## What "safe" means here
 *
 * The document is written by a stranger and is rendered inside a `sandbox`ed iframe with a CSP of its
 * own (see {@link renderableDocument}), so the browser is already refusing to run its scripts, give it
 * an origin, or let it reach the network. This function is the second half of that, and it is not
 * redundant: the sandbox stops the page *doing* things, and this stops it *fetching* things.
 *
 * - **Remote images are not loaded** until a person asks for them, which is the one privacy decision a
 *   mail client cannot get wrong. A remote image in a mail is a read receipt: it tells the sender the
 *   moment you opened it, from which address, on what. They are replaced by a placeholder that keeps
 *   the layout, and their URLs are handed back so the caller can offer to load them (through the
 *   service — never from the browser, which is held to `img-src 'self'`).
 * - **Scripts, frames, objects and imports are removed** rather than trusted to the sandbox, so that a
 *   change to the frame's attributes can never quietly become the only thing standing between a mail
 *   and the page.
 * - **Styles are kept**, because they are most of what makes a mail look like itself, but the URLs in
 *   them are not: `url(...)` pointing anywhere remote is a fetch with the same tracking properties as
 *   an image, and CSS is where a mail hides one.
 */

/** What a sanitised body carries back: the markup, and what was held back from it. */
export interface SanitisedHtml {
    html: string;
    /** Absolute URLs of images that were blocked, in document order, without duplicates. */
    blocked: string[];
}

/** Elements that never survive, whatever they claim to be. */
const FORBIDDEN = ["script", "iframe", "frame", "frameset", "object", "embed", "applet", "base", "link", "form"];

/** Attributes that execute or navigate. `on*` is handled separately, by prefix. */
const FORBIDDEN_ATTRIBUTES = ["srcdoc", "formaction", "ping", "http-equiv"];

/** A URL that leaves this machine. `cid:` is a mail's own attachment; `data:` is already inline. */
function isRemote(url: string): boolean {
    return /^(https?:)?\/\//i.test(url.trim());
}

/**
 * A 1×1 transparent GIF. Used in place of a blocked image so the layout keeps its shape — a mail
 * whose images all collapse to nothing reflows into something the sender never wrote.
 */
const PLACEHOLDER = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

/** Strips remote `url(...)` out of a style declaration or stylesheet, leaving the rest of it alone. */
function stripRemoteUrls(css: string): string {
    return css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (whole, _quote: string, url: string) =>
        isRemote(url) ? "none" : whole
    );
}

/**
 * Parses, cleans and returns the body of the sender's document.
 *
 * `DOMParser` rather than a regex or `innerHTML`: parsing into an inert document is the only way to
 * walk a stranger's markup without a browser deciding to load half of it on the way. An inert document
 * fetches nothing — no images, no stylesheets — which is what makes it safe to do this before the
 * blocking decisions rather than after.
 */
export function sanitiseMailHtml(source: string): SanitisedHtml {
    const parsed = new DOMParser().parseFromString(source, "text/html");
    const blocked: string[] = [];

    for (const element of parsed.querySelectorAll(FORBIDDEN.join(","))) {
        element.remove();
    }

    for (const style of parsed.querySelectorAll("style")) {
        style.textContent = stripRemoteUrls(style.textContent ?? "");
    }

    for (const element of Array.from(parsed.querySelectorAll("*"))) {
        for (const attribute of Array.from(element.attributes)) {
            const name = attribute.name.toLowerCase();
            if (name.startsWith("on") || FORBIDDEN_ATTRIBUTES.includes(name)) {
                element.removeAttribute(attribute.name);
                continue;
            }
            if (name === "style") {
                element.setAttribute("style", stripRemoteUrls(attribute.value));
            }
            // `javascript:` in any URL-bearing attribute. The sandbox would refuse to run it; removing
            // it means the link is visibly dead rather than silently doing nothing when clicked.
            if ((name === "href" || name === "src" || name === "action") && /^\s*javascript:/i.test(attribute.value)) {
                element.removeAttribute(attribute.name);
            }
        }
    }

    for (const image of parsed.querySelectorAll("img")) {
        const source = image.getAttribute("src") ?? "";
        if (!isRemote(source)) {
            continue;
        }
        const absolute = source.startsWith("//") ? `https:${source}` : source;
        if (!blocked.includes(absolute)) {
            blocked.push(absolute);
        }
        // The original is kept on the element so that loading the images later is a substitution
        // rather than a second parse of markup that has already been cleaned once.
        image.setAttribute("data-note-blocked-src", absolute);
        image.setAttribute("src", PLACEHOLDER);
        image.setAttribute("alt", image.getAttribute("alt") || "Image not loaded");
    }

    // Every link opens away from here, and tells the far end nothing about where it was clicked.
    for (const link of parsed.querySelectorAll("a[href]")) {
        link.setAttribute("target", "_blank");
        link.setAttribute("rel", "noreferrer noopener");
    }

    return { html: parsed.body.innerHTML, blocked };
}

/**
 * Puts blocked images back, given what the service fetched for them.
 *
 * The map is URL → `data:` URI, because a sandboxed frame has an opaque origin: a same-origin blob URL
 * in it would be a *cross*-origin request with no cookie on it, and the platform would rightly refuse
 * to serve the bytes. Inlining is the only shape that works, and for images somebody has just asked to
 * see it is the cheaper of the two anyway — they are already in memory.
 */
export function withImages(html: string, images: Map<string, string>): string {
    const parsed = new DOMParser().parseFromString(html, "text/html");
    for (const image of parsed.querySelectorAll("img[data-note-blocked-src]")) {
        const original = image.getAttribute("data-note-blocked-src") ?? "";
        const inline = images.get(original);
        if (inline) {
            image.setAttribute("src", inline);
            image.removeAttribute("data-note-blocked-src");
        }
    }
    return parsed.body.innerHTML;
}

/**
 * Resolves the mail's **own** images — the `cid:` parts a sender attached and referred to from the
 * body: a logo in a signature, the pictures of a newsletter.
 *
 * These are loaded without asking, and that is the right default: they came with the message, they
 * are already stored, and displaying them tells the sender nothing at all because nothing is fetched.
 * The privacy question that governs remote images simply does not arise here.
 *
 * A `cid:` reference that matches no part is left alone, and draws as the broken image it is — the
 * sender's mistake, shown rather than hidden.
 */
export function withInlineParts(html: string, parts: Map<string, string>): string {
    const parsed = new DOMParser().parseFromString(html, "text/html");
    for (const image of parsed.querySelectorAll('img[src^="cid:"], img[SRC^="cid:"]')) {
        const cid = (image.getAttribute("src") ?? "").slice(4).replace(/^<|>$/g, "");
        const inline = parts.get(cid);
        if (inline) {
            image.setAttribute("src", inline);
        }
    }
    return parsed.body.innerHTML;
}

/** The `cid:` references a body makes, so the caller knows which parts it has to fetch. */
export function inlineReferences(html: string): string[] {
    const parsed = new DOMParser().parseFromString(html, "text/html");
    const found: string[] = [];
    for (const image of parsed.querySelectorAll('img[src^="cid:"]')) {
        const cid = (image.getAttribute("src") ?? "").slice(4).replace(/^<|>$/g, "");
        if (cid && !found.includes(cid)) {
            found.push(cid);
        }
    }
    return found;
}

/**
 * The document that actually goes into the frame: the cleaned body, a stylesheet that makes an
 * unstyled mail readable, and a CSP.
 *
 * The CSP is the belt to the sandbox's braces, and it is deliberately absolute — `default-src 'none'`
 * means a mail that finds a way to name a URL still cannot reach it, whatever this file failed to
 * strip. `img-src data:` is what lets an image the user asked for be inlined; nothing else is allowed
 * to load at all.
 *
 * The colours are handed in rather than inherited, because the frame is a document of its own and
 * inherits nothing from the shadow root around it. A mail that specifies its own colours keeps them —
 * these are only the floor.
 */
export function renderableDocument(
    body: string,
    theme: { foreground: string; background: string; dark: boolean }
): string {
    return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; form-action 'none'; base-uri 'none'">
<style>
  /* So a mail that styles nothing gets the reader's theme, and one that styles half of itself gets
     form controls and scrollbars that match rather than a white strip in a dark page. */
  html { color-scheme: ${theme.dark ? "dark" : "light"}; }
  body {
    margin: 0;
    padding: 0.75rem 1rem;
    color: ${theme.foreground};
    background: ${theme.background};
    font: 14px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
    overflow-wrap: break-word;
  }
  /* A mail's own table layout is load-bearing; only stop it from forcing a horizontal scrollbar. */
  img, table { max-width: 100%; }
  img { height: auto; }
  /*
   * A blocked image is a 1x1 transparent pixel, and a 1x1 pixel with the sender's width=600 on it and
   * height:auto under it becomes a 600px *square* of nothing — which is what a newsletter's hero
   * image turned into: an empty half-screen where a banner belongs. So a blocked image is drawn as
   * what it is, a small marked-out box, rather than as the shape of the thing that is missing.
   */
  img[data-note-blocked-src] {
    width: auto !important;
    height: 1.5rem !important;
    min-width: 1.5rem;
    box-sizing: border-box;
    border: 1px dashed currentColor;
    border-radius: 3px;
    opacity: 0.4;
  }
  a { color: inherit; }
  blockquote {
    margin: 0.5rem 0;
    padding-left: 0.75rem;
    border-left: 2px solid currentColor;
    opacity: 0.7;
  }
</style>
</head>
<body>${body}</body>
</html>`;
}
