import { decodeEntities } from "./entities.js";

/**
 * The tokeniser behind every html paste: a string of markup in, a tree of elements and text out.
 *
 * A module of its own because it is the one part of the way in that knows nothing about markdown —
 * the tag tables, the implicit closes and the recovery from broken markup are about html alone, and
 * `html-markdown.ts` reads the tree without caring how it was built.
 */

/** A run of text, entities already decoded. */
interface HtmlText {
    type: "text";
    text: string;
}

/** An element with its attributes (names lower-cased, values decoded) and its children in order. */
export interface HtmlElement {
    type: "element";
    tag: string;
    attrs: Record<string, string>;
    children: HtmlNode[];
}

/** One node of the parsed tree. */
export type HtmlNode = HtmlText | HtmlElement;

const VOID_TAGS: ReadonlySet<string> = new Set([
    "area",
    "base",
    "br",
    "col",
    "embed",
    "hr",
    "img",
    "input",
    "link",
    "meta",
    "param",
    "source",
    "track",
    "wbr"
]);

/** Content we drop rather than render: it is markup for machines, not text for the reader. */
const DROPPED_TAGS: ReadonlySet<string> = new Set(["script", "style", "head", "title", "meta", "link", "noscript"]);

/** The elements that start a block of their own; anything else is inline content. */
export const BLOCK_TAGS: ReadonlySet<string> = new Set([
    "address",
    "article",
    "aside",
    "blockquote",
    "body",
    "center",
    "dd",
    "div",
    "dl",
    "dt",
    "fieldset",
    "figcaption",
    "figure",
    "footer",
    "form",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "header",
    "hr",
    "html",
    "li",
    "main",
    "nav",
    "ol",
    "p",
    "pre",
    "section",
    "table",
    "tbody",
    "td",
    "tfoot",
    "th",
    "thead",
    "tr",
    "ul"
]);

/** Which open elements a start tag implicitly closes. Absent tags close nothing but an open `p`. */
const IMPLICIT_CLOSE: Record<string, readonly string[]> = {
    li: ["li", "p"],
    tr: ["td", "th", "tr", "p"],
    td: ["td", "th", "p"],
    th: ["td", "th", "p"],
    thead: ["td", "th", "tr", "p"],
    tbody: ["td", "th", "tr", "thead", "p"],
    tfoot: ["td", "th", "tr", "tbody", "p"],
    dd: ["dd", "dt", "p"],
    dt: ["dd", "dt", "p"]
};

const ATTRIBUTE = /([^\s"'>/=]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s"'>`]*))?/g;

function parseAttributes(text: string): Record<string, string> {
    const attrs: Record<string, string> = {};
    ATTRIBUTE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = ATTRIBUTE.exec(text)) !== null) {
        const raw = match[2] ?? "";
        const value = raw.startsWith('"') || raw.startsWith("'") ? raw.slice(1, -1) : raw;
        attrs[match[1]!.toLowerCase()] = decodeEntities(value);
    }
    return attrs;
}

/** The `>` that ends a tag, ignoring the ones inside quoted attribute values. */
function findTagEnd(html: string, from: number): number {
    let quote = "";
    for (let index = from; index < html.length; index++) {
        const char = html[index]!;
        if (quote) {
            if (char === quote) {
                quote = "";
            }
        } else if (char === '"' || char === "'") {
            quote = char;
        } else if (char === ">") {
            return index;
        }
    }
    return -1;
}

/** Appends `text`, entities decoded, as a text node of `parent`; empty text adds nothing. */
function appendText(parent: HtmlElement, text: string): void {
    if (text.length > 0) {
        parent.children.push({ type: "text", text: decodeEntities(text) });
    }
}

/** Pops open elements while the innermost is one of `tags`, never the root at the bottom of `stack`. */
function closeWhile(stack: HtmlElement[], tags: readonly string[]): void {
    while (stack.length > 1 && tags.includes(stack[stack.length - 1]!.tag)) {
        stack.pop();
    }
}

/** Closes the innermost open `tag` and everything inside it; an end tag with nothing open to close is ignored. */
function closeOpen(stack: HtmlElement[], tag: string): void {
    const open = stack.findLastIndex((element) => element.tag === tag);
    if (open > 0) {
        stack.length = open;
    }
}

/**
 * Where parsing resumes after the comment, doctype or processing instruction that starts at `lt` —
 * the end of the input when it is unterminated — or `undefined` when none starts there.
 */
function afterDeclaration(html: string, lt: number): number | undefined {
    if (html.startsWith("<!--", lt)) {
        const end = html.indexOf("-->", lt);
        return end < 0 ? html.length : end + 3;
    }
    if (html.startsWith("<!", lt) || html.startsWith("<?", lt)) {
        const end = html.indexOf(">", lt);
        return end < 0 ? html.length : end + 1;
    }
    return undefined;
}

/**
 * Where parsing resumes after a dropped element whose start tag ends just before `index`: past its
 * end tag (or at the end of the input when it has none), and at `index` itself for a void tag.
 */
function afterDropped(html: string, tag: string, index: number): number {
    const close = html.toLowerCase().indexOf(`</${tag}`, index);
    if (VOID_TAGS.has(tag)) {
        return index;
    }
    return close < 0 ? html.length : findTagEnd(html, close) + 1 || html.length;
}

/**
 * Parses `html` into a tree, never throwing: unknown elements are kept, a stray `<` is text, dropped
 * elements (`script`, `style`, …) contribute nothing, and anything left open is closed at the end.
 */
export function parseHtml(html: string): HtmlNode[] {
    const root: HtmlElement = { type: "element", tag: "#root", attrs: {}, children: [] };
    const stack: HtmlElement[] = [root];
    const top = (): HtmlElement => stack[stack.length - 1]!;

    let index = 0;
    while (index < html.length) {
        const lt = html.indexOf("<", index);
        if (lt < 0) {
            appendText(top(), html.slice(index));
            break;
        }
        appendText(top(), html.slice(index, lt));

        const declarationEnd = afterDeclaration(html, lt);
        if (declarationEnd !== undefined) {
            index = declarationEnd;
            continue;
        }

        const name = /^<\/?([a-zA-Z][a-zA-Z0-9:-]*)/.exec(html.slice(lt, lt + 64));
        const end = name ? findTagEnd(html, lt + 1) : -1;
        if (!name || end < 0) {
            // A stray `<` is text. This is the branch that makes malformed input harmless.
            appendText(top(), "<");
            index = lt + 1;
            continue;
        }

        const tag = name[1]!.toLowerCase();
        const closing = html[lt + 1] === "/";
        index = end + 1;

        if (closing) {
            closeOpen(stack, tag);
            continue;
        }

        if (DROPPED_TAGS.has(tag)) {
            index = afterDropped(html, tag, index);
            continue;
        }

        closeWhile(stack, IMPLICIT_CLOSE[tag] ?? (BLOCK_TAGS.has(tag) ? ["p"] : []));

        const element: HtmlElement = {
            type: "element",
            tag,
            attrs: parseAttributes(html.slice(lt + 1 + tag.length, end)),
            children: []
        };
        top().children.push(element);
        if (!VOID_TAGS.has(tag) && html[end - 1] !== "/") {
            stack.push(element);
        }
    }
    return root.children;
}
