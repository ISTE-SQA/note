/**
 * The package runs in Node and in a worker as well as in the browser, so it cannot borrow the DOM's
 * entity table. Only the entities that actually occur in markdown and in pasted HTML are decoded;
 * anything else is left as written, which is what a markdown source file would show anyway.
 */

const NAMED: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
    ndash: "–",
    mdash: "—",
    hellip: "…",
    lsquo: "‘",
    rsquo: "’",
    ldquo: "“",
    rdquo: "”",
    laquo: "«",
    raquo: "»",
    copy: "©",
    reg: "®",
    trade: "™",
    deg: "°",
    middot: "·",
    bull: "•",
    times: "×",
    shy: ""
};

const ENTITY = /&(#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-zA-Z][a-zA-Z0-9]{1,31});/g;

/**
 * Decodes numeric references and the named entities in `NAMED`. Anything else — an unknown name, a
 * surrogate, a code point out of range — is left exactly as written rather than throwing.
 */
export function decodeEntities(text: string): string {
    if (!text.includes("&")) {
        return text;
    }
    return text.replace(ENTITY, (whole, body: string) => {
        if (body[0] === "#") {
            const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
            // Surrogates and out-of-range code points would throw; leaving them literal cannot.
            if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
                return whole;
            }
            return String.fromCodePoint(code);
        }
        return NAMED[body] ?? whole;
    });
}

/** Text content: `&`, `<` and `>` only — quoting inside text is what breaks naive sanitisers. */
export function escapeHtmlText(text: string): string {
    return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Escapes a value for a double-quoted attribute: {@link escapeHtmlText} plus `"`. */
export function escapeHtmlAttribute(value: string): string {
    return escapeHtmlText(value).replace(/"/g, "&quot;");
}
