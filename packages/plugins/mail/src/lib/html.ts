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
 * own (see {@link renderableDocument}), so the browser is already refusing to run its scripts or let it
 * reach the network. This function is the second half of that, and it is not redundant: the sandbox
 * stops the page *doing* things, and this stops it *fetching* things.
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

/**
 * Elements that fetch media the way an `img` fetches a picture, and are held back the same way.
 *
 * A `video`, its `poster`, an `audio`, a `track` of subtitles and a `source` inside any of them are
 * each a request to the sender's server the moment the mail is opened — a read receipt with a
 * different content type. There is no placeholder that keeps the layout for them the way the
 * transparent GIF does for an image, and a mail is not a place to play a video from a stranger, so a
 * remote one simply loses its source and draws as the empty player it is.
 */
const MEDIA_ELEMENTS = ["video", "audio", "track", "source"];

/** A URL that leaves this machine. `cid:` is a mail's own attachment; `data:` is already inline. */
function isRemote(url: string): boolean {
    return /^(https?:)?\/\//i.test(url.trim());
}

/**
 * A 1×1 transparent GIF. Used in place of a blocked image so the layout keeps its shape — a mail
 * whose images all collapse to nothing reflows into something the sender never wrote.
 */
const PLACEHOLDER = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

/**
 * The schemes each URL-bearing attribute may name.
 *
 * `href` is the one that leaves the application. A mail is the only document here written by
 * somebody who is not the reader, and the desktop app hands a clicked link to the operating system,
 * which opens far more than web pages: `file:` reaches a network share, `ms-msdt:` and `search-ms:`
 * reach Windows itself, and every installed application registers schemes of its own (security audit
 * 2026-09-07, M5). The window refuses those too now; a stranger's markup is worth refusing twice.
 *
 * `src` keeps two more, and both stay inside the document: `cid:` is a part of this very mail, which
 * `resolveCidImages` below turns into a `data:` URI, and `data:` is already inline. Neither reaches
 * the network, which the frame's own `img-src data:` is what actually holds.
 *
 * `action` belongs to a `form`, which `FORBIDDEN` removes outright; it is named here so that the
 * rule does not depend on that staying true.
 */
const ALLOWED_SCHEMES: Record<string, RegExp> = {
    href: /^(https?|mailto):/,
    src: /^(https?|data|cid):/,
    action: /^https?:/
};

/**
 * Which rule a URL-bearing attribute is read by, or `undefined` for one that names no URL.
 *
 * **A namespaced `href` is an `href`.** `xlink:href` on an SVG anchor is how an SVG links, and the
 * browser follows it exactly as it follows the plain attribute — so a mail with an inline SVG in it
 * kept every scheme this file exists to refuse (security review 2026-09-17, L19). The suffix is
 * matched rather than the one name, because `xlink` is a prefix a document chooses: `xl:href` is the
 * same attribute under another name, and a rule that spelled out `xlink:href` would be a rule about
 * the fashionable spelling of it.
 */
function urlRuleFor(name: string): "href" | "src" | "action" | undefined {
    if (name === "href" || name.endsWith(":href")) {
        return "href";
    }
    if (name === "src" || name.endsWith(":src")) {
        return "src";
    }
    return name === "action" ? "action" : undefined;
}

/**
 * Whether a URL-bearing attribute may keep its value.
 *
 * Control characters come out before the scheme is read, because `java\nscript:` is a URL a
 * browser normalises back into one — the same reason `@note/editor-model` strips them. A value with
 * no scheme of its own is kept: a fragment, a path or `//host` resolves against the frame, and can
 * only ever be http(s).
 */
function schemeAllowed(attribute: "href" | "src" | "action", value: string): boolean {
    const normalised = value
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u001f\u007f]/g, "")
        .trim()
        .toLowerCase();
    if (!/^[a-z][a-z0-9+.-]*:/.test(normalised)) {
        return true;
    }
    return ALLOWED_SCHEMES[attribute].test(normalised);
}

/** Strips remote `url(...)` out of a style declaration or stylesheet, leaving the rest of it alone. */
function stripRemoteUrls(css: string): string {
    return css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (whole, _quote: string, url: string) =>
        isRemote(url) ? "none" : whole
    );
}

/**
 * Everything in a stranger's markup that **runs or navigates**, taken out: the half of cleaning a
 * mail that holds wherever the markup goes next.
 *
 * Split from {@link sanitiseMailHtml} because the other half — remote pictures and stylesheet URLs
 * held back — is a decision about *this reader*, and a mail being quoted in a reply is going to
 * somebody else, whose client makes that decision for them (`quotableHtml`). What never travels
 * either way is a script, a frame, a form, an `on*` handler or a `javascript:` link.
 */
export function removeActive(parsed: Document): void {
    for (const element of parsed.querySelectorAll(FORBIDDEN.join(","))) {
        element.remove();
    }

    for (const element of Array.from(parsed.querySelectorAll("*"))) {
        for (const attribute of Array.from(element.attributes)) {
            const name = attribute.name.toLowerCase();
            if (name.startsWith("on") || FORBIDDEN_ATTRIBUTES.includes(name)) {
                element.removeAttribute(attribute.name);
                continue;
            }
            // What a URL-bearing attribute may address. The attribute is removed rather than
            // rewritten, so a refused link draws as dead text rather than silently doing nothing
            // when it is clicked.
            const rule = urlRuleFor(name);
            if (rule && !schemeAllowed(rule, attribute.value)) {
                element.removeAttribute(attribute.name);
            }
            // A `srcset` is a second source for the same picture, chosen by the browser for the
            // screen it is drawing on, and nothing reads it — so an image held back by its `src`
            // would be fetched through this one instead. It carries no content this side needs, so
            // it goes rather than being blocked and put back.
            if (name === "srcset" || name === "imagesrcset") {
                element.removeAttribute(attribute.name);
            }
        }
    }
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

    removeActive(parsed);

    for (const style of parsed.querySelectorAll("style")) {
        style.textContent = stripRemoteUrls(style.textContent ?? "");
    }
    for (const element of parsed.querySelectorAll("[style]")) {
        element.setAttribute("style", stripRemoteUrls(element.getAttribute("style") ?? ""));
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

    // Media the mail would fetch on its own: see {@link MEDIA_ELEMENTS}. `poster` is a picture and is
    // exactly an `img` in a video's clothing.
    for (const element of parsed.querySelectorAll(MEDIA_ELEMENTS.join(","))) {
        for (const name of ["src", "poster"]) {
            if (isRemote(element.getAttribute(name) ?? "")) {
                element.removeAttribute(name);
            }
        }
    }

    // Every link opens away from here, and tells the far end nothing about where it was clicked —
    // an SVG anchor included, which links through `xlink:href` and is an `a` like any other.
    for (const link of parsed.querySelectorAll("a")) {
        if (!Array.from(link.attributes).some((attribute) => urlRuleFor(attribute.name.toLowerCase()) === "href")) {
            continue;
        }
        link.setAttribute("target", "_blank");
        link.setAttribute("rel", "noreferrer noopener");
    }

    // The sender's stylesheets have already had their remote URLs removed above.
    return { html: serialised(parsed), blocked };
}

/**
 * A parsed mail back to markup: the body, with the sender's stylesheets carried into it.
 *
 * Only the body's markup is handed on, and a newsletter's `<style>` is in its `<head>` — so every
 * class-based rule a mail had was dropped: banners lost their colour, cards their background, and text
 * meant for a dark banner came out white on the white page around it. A `<style>` is as valid at the
 * top of the body as in the head.
 *
 * **Every step that parses the markup again has to use this**, because the parser moves those styles
 * straight back: a `<style>` before anything else in a document is a head element, wherever the string
 * put it. Putting a mail's pictures back used to return `body.innerHTML`, and a mail with an inline
 * logo — nearly every Outlook signature — lost its stylesheet the moment the logo arrived.
 */
export function serialised(parsed: Document): string {
    const headStyles = Array.from(parsed.head.querySelectorAll("style"))
        .map((style) => style.outerHTML)
        .join("");
    return headStyles + parsed.body.innerHTML;
}

/**
 * Puts blocked images back, given what the service fetched for them.
 *
 * The map is URL → `data:` URI, because `img-src data:` is the whole of what this document may load: a
 * blob URL or a link back to the platform is a fetch, and there is no fetch this frame is allowed to
 * make. Inlining is the only shape that works, and for images somebody has just asked to see it is the
 * cheaper of the two anyway — they are already in memory.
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
    return serialised(parsed);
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
    return serialised(parsed);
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
 * these are only the floor. `border` is the scrollbar's, and is optional: a caller that does not know
 * the reader's tokens gets a grey that is right in both themes rather than nothing at all.
 */
export function renderableDocument(
    body: string,
    theme: {
        foreground: string;
        background: string;
        dark: boolean;
        border?: string;
        /** The reader's accent, for the `Ctrl+F` marks. Optional: a document with none simply has none. */
        primary?: string;
        primaryForeground?: string;
    }
): string {
    const thumb = theme.border || (theme.dark ? "#454545" : "#d4d4d4");
    /**
     * The find marks, restated in here.
     *
     * A highlight is styled by the document the words are in, and this document is nobody's shadow
     * root — so `base.css` does not reach it however the frame is styled from outside. The *ranges*
     * come from the page around it (`@note/ui/lib/find-text`), which can reach this document because
     * the frame is same-origin; only the rule has to live here. No accent, no marks: a reader whose
     * theme could not be read gets the list and the scroll, which is the part that matters.
     */
    const marks = theme.primary
        ? `
  ::highlight(note-find) {
    background-color: color-mix(in oklab, ${theme.primary} 28%, transparent);
    color: ${theme.foreground};
  }
  ::highlight(note-find-active) {
    background-color: ${theme.primary};
    color: ${theme.primaryForeground || theme.background};
  }`
        : "";
    return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; form-action 'none'; base-uri 'none'">
<style>
${baseRules(theme)}${scrollbarRules(thumb)}${IMAGE_RULES}${marks}${QUOTE_RULES}</style>
</head>
<body>${body}</body>
</html>`;
}

/** The floor of the frame's stylesheet: the reader's colour scheme, colours and font on the body. */
function baseRules(theme: { foreground: string; background: string; dark: boolean }): string {
    return `  /* So a mail that styles nothing gets the reader's theme, and one that styles half of itself gets
     form controls and scrollbars that match rather than a white strip in a dark page. */
  html { color-scheme: ${theme.dark ? "dark" : "light"}; }
  /*
   * No padding of its own. The card this frame sits in already insets it, and a second inset here read
   * as a mail floating inside a box a size too big for it. The one thing the frame owes its host is a
   * measurable height, and padding here is height that belongs to nothing.
   */
  /*
   * An automatic height on both, and it is load-bearing rather than tidy: the host sizes this frame
   * from the body's height, and a mail that sets a body height of 100% — a common way to paint a
   * background across a mail client's pane — would answer with the height of the frame it is already
   * in, and never with its own.
   */
  html, body { height: auto; }
  body {
    /*
     * A block formatting context, so that the body's height is the whole of what is inside it. Without
     * it a child's bottom margin collapses *through* the body and a float is not counted at all — so
     * the measured height came up a line short and the last line of a mail was clipped by the frame
     * that had just been sized to fit it.
     */
    display: flow-root;
    margin: 0;
    padding: 0;
    color: ${theme.foreground};
    background: ${theme.background};
    font: 14px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
    overflow-wrap: break-word;
  }

`;
}

/** The platform's scrollbar, restated inside the frame, in the thumb colour given. */
function scrollbarRules(thumb: string): string {
    return `  /*
   * The platform's scrollbar, restated. A frame is a document of its own — nothing of the shell's
   * stylesheet reaches it, and neither does the plugin's — so a mail long enough to scroll drew the
   * operating system's bar in the middle of an application that has its own everywhere else.
   * The \`@supports\` keeps the two mechanisms apart, as \`index.css\` explains: Chromium disables
   * \`::-webkit-scrollbar\` on any element that sets a standard scrollbar property.
   */
  @supports not selector(::-webkit-scrollbar) {
    * { scrollbar-width: thin; scrollbar-color: ${thumb} transparent; }
  }
  ::-webkit-scrollbar { width: 10px; height: 10px; }
  ::-webkit-scrollbar-track, ::-webkit-scrollbar-corner { background: transparent; }
  ::-webkit-scrollbar-thumb {
    background-color: ${thumb};
    background-clip: content-box;
    border: 1px solid transparent;
    border-radius: 9999px;
  }
`;
}

/** How images are drawn in the frame: kept inside it, zoomable, and a blocked one as a marked box. */
const IMAGE_RULES = `  /* A mail's own table layout is load-bearing; only stop it from forcing a horizontal scrollbar. */
  img, table { max-width: 100%; }
  /* A picture opens the shell's viewer: the host listens for clicks on this document, in
     MailHtmlView.vue. One the sender made into a link stays a link. */
  img { cursor: zoom-in; }
  a img { cursor: pointer; }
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
  a { color: inherit; }`;

/** Quotes, and the folded trail of a reply with the control that unfolds it. */
const QUOTE_RULES = `
  blockquote {
    margin: 0.5rem 0;
    padding-left: 0.75rem;
    border-left: 2px solid currentColor;
    opacity: 0.7;
  }
  /*
   * The quoted trail of a reply, folded away (\`lib/quoted.ts\`). \`!important\` because the sender's own
   * stylesheet is in this document too, and a \`div { display: block }\` in it would otherwise beat the
   * user agent's rule for [hidden] and unfold every quote in the mailbox.
   *
   * The attribute is the state: \`MailHtmlView.vue\` adds and removes it from out here, because nothing
   * in this document runs — it has no \`allow-scripts\` and must not — and because the panel's Ctrl+F
   * skips what carries \`hidden\`, so a folded quote is out of the search as well as off the page.
   */
  [data-note-quoted][hidden] { display: none !important; }
  /* The control that unfolds it, styled as the ellipsis every mail client draws for this. */
  button[data-note-quote-toggle] {
    display: inline-block;
    margin: 0.35rem 0;
    padding: 0 0.5rem;
    font: inherit;
    font-size: 0.875em;
    line-height: 1.35;
    letter-spacing: 0.1em;
    color: inherit;
    cursor: pointer;
    background: color-mix(in oklab, currentColor 14%, transparent);
    border: 1px solid color-mix(in oklab, currentColor 22%, transparent);
    border-radius: 9999px;
    opacity: 0.65;
  }
  button[data-note-quote-toggle]:hover { opacity: 1; }
  button[data-note-quote-toggle]:focus-visible { outline: 2px solid currentColor; outline-offset: 1px; }
`;
