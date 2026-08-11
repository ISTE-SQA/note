/**
 * The one rule about URLs, in the one place every renderer goes through.
 *
 * A document's text is user input, and `[click me](javascript:…)` is the only way that text can turn
 * into code. The shell's CSP already refuses to run a `javascript:` navigation — `script-src` without
 * `'unsafe-inline'` covers those URLs — but this is not a CSP-shaped problem: the same AST is rendered
 * by the export service, pasted into mail as html, and shown wherever a plugin puts it, and only one
 * of those places has our policy attached.
 *
 * So it is settled at the AST, before any renderer sees it. `astToHtml`, the Vue renderer and the
 * editor's widgets all read the sanitised value, and none of them has a rule of its own to forget.
 */

/**
 * Schemes a document may address. `blob:` is here because the file plugin shows an upload from an
 * object URL before it has a real one; `data:` is not, because a `data:text/html` link is the same
 * problem wearing a different hat.
 */
const ALLOWED = /^(https?|mailto|tel|blob):/;

/** Returns the URL if a renderer may emit it, `null` if it must not. */
export function safeUrl(url: string): string | null {
    const trimmed = url.trim();
    if (trimmed === "") {
        return null;
    }
    // Control characters are stripped before the scheme is read, because `java\nscript:` is a URL a
    // browser will happily normalise back into one that runs. `no-control-regex` is disabled for
    // exactly the reason the rule exists: matching control characters here is the point.
    // eslint-disable-next-line no-control-regex
    const normalised = trimmed.replace(/[\u0000-\u001f\u007f]/g, "");
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(normalised)) {
        return ALLOWED.test(normalised.toLowerCase()) ? trimmed : null;
    }
    // Relative, absolute-path, fragment and protocol-relative URLs carry no scheme of their own and
    // resolve against the page — which is our own origin.
    return trimmed;
}
