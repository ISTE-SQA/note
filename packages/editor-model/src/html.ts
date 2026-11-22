import type { Block, DocumentAst, Inline, ListItem } from "./ast.js";
import type { EmbedMode, EmbedRef } from "./embeds.js";
import { decodeEmbed, encodeEmbed } from "./embeds.js";
import { decodeEntities, escapeHtmlAttribute, escapeHtmlText } from "./entities.js";
import { encodeWidth, readWidth } from "./options.js";
import { formatTimestamp } from "./timestamp.js";

/**
 * The `text/html` clipboard flavour, and the way back in from a paste that did not come from us.
 *
 * Out: an embed becomes `<span data-note-embed>` so that a round-trip through an editor that keeps
 * unknown attributes (most of them) brings the reference home rather than a dead placeholder.
 *
 * In: a hand-written tokeniser, because the package is pure — the server pastes too (mail ingest,
 * agent output) and there is no DOM there. The bar is "no data loss and never throws", not
 * correctness against the html spec: unknown elements contribute their text, broken markup is
 * closed at the end of the document, and nothing here can fail in a way that eats a paste.
 */

export interface HtmlOptions {
    /**
     * What an embed becomes, told whether it stood on a line of its own. Omitted means the clipboard's
     * `<span data-note-embed>`; a mail being sent writes the container itself in, or nothing (ADR 0050).
     */
    embed?(ref: EmbedRef, block: boolean): string;
}

type EmbedRenderer = (ref: EmbedRef, block: boolean) => string;

export function astToHtml(ast: DocumentAst, options: HtmlOptions = {}): string {
    const embed: EmbedRenderer =
        options.embed ??
        // A block embed is wrapped so that reading it back yields a paragraph containing only the
        // embed, which is exactly the shape `toAst` calls a block embed.
        ((ref, block) => (block ? `<p>${embedToHtml(ref)}</p>` : embedToHtml(ref)));
    return ast.blocks.map((block) => blockToHtml(block, embed)).join("\n");
}

/**
 * A width chosen for one embed or one picture, as an attribute of ours.
 *
 * Ours rather than the html one, and that is not fussiness: `<img width>` is a pixel count, and the
 * number here is a percentage of whatever the thing is inside (`options.ts`). Writing it into an
 * attribute that means something else would give every other application a wrong answer, and give us
 * a wrong one back on the way home.
 */
function widthAttribute(width: number | undefined): string {
    return width === undefined ? "" : ` data-note-width="${width}"`;
}

function widthOf(node: HtmlElement): number | undefined {
    return readWidth(new Map([["width", attributeOf(node, "data-note-width") ?? ""]]));
}

function embedToHtml(ref: EmbedRef): string {
    return `<span data-note-embed="${escapeHtmlAttribute(ref.containerId)}" data-note-mode="${ref.mode}"${widthAttribute(ref.width)}></span>`;
}

function blockToHtml(block: Block, embed: EmbedRenderer): string {
    switch (block.kind) {
        case "paragraph":
            return `<p>${inlinesToHtml(block.children, embed)}</p>`;
        case "heading":
            return `<h${block.level}>${inlinesToHtml(block.children, embed)}</h${block.level}>`;
        case "blockquote":
            return `<blockquote>${block.children.map((child) => blockToHtml(child, embed)).join("\n")}</blockquote>`;
        case "list":
            return listToHtml(block.ordered, block.start, block.items, embed);
        case "code": {
            const language = block.language ? ` class="language-${escapeHtmlAttribute(block.language)}"` : "";
            return `<pre><code${language}>${escapeHtmlText(block.value)}</code></pre>`;
        }
        case "embed":
            return embed(block.ref, true);
        case "thematicBreak":
            return "<hr>";
    }
}

function listToHtml(
    ordered: boolean,
    start: number | undefined,
    items: readonly ListItem[],
    embed: EmbedRenderer
): string {
    const tag = ordered ? "ol" : "ul";
    const startAttr = ordered && start !== undefined && start !== 1 ? ` start="${start}"` : "";
    const body = items
        .map((item) => {
            // GitHub's own checkbox markup, so a task list pasted into or out of a wiki survives.
            const checkbox =
                item.checked === undefined ? "" : `<input type="checkbox" disabled${item.checked ? " checked" : ""}> `;
            return `<li>${checkbox}${itemContentToHtml(item.children, embed)}</li>`;
        })
        .join("\n");
    return `<${tag}${startAttr}>\n${body}\n</${tag}>`;
}

/** A one-paragraph item stays inline, so a tight list does not come back as a loose one. */
function itemContentToHtml(blocks: readonly Block[], embed: EmbedRenderer): string {
    if (blocks.length === 1 && blocks[0]!.kind === "paragraph") {
        return inlinesToHtml(blocks[0]!.children, embed);
    }
    return blocks.map((block) => blockToHtml(block, embed)).join("\n");
}

function inlinesToHtml(inlines: readonly Inline[], embed: EmbedRenderer): string {
    return inlines.map((inline) => inlineToHtml(inline, embed)).join("");
}

function inlineToHtml(inline: Inline, embed: EmbedRenderer): string {
    switch (inline.kind) {
        case "text":
            return escapeHtmlText(inline.value);
        case "strong":
            return `<strong>${inlinesToHtml(inline.children, embed)}</strong>`;
        case "emphasis":
            return `<em>${inlinesToHtml(inline.children, embed)}</em>`;
        case "strike":
            return `<s>${inlinesToHtml(inline.children, embed)}</s>`;
        case "code":
            return `<code>${escapeHtmlText(inline.value)}</code>`;
        case "link": {
            const title = inline.title === undefined ? "" : ` title="${escapeHtmlAttribute(inline.title)}"`;
            // `toAst` empties the href of a link whose scheme no renderer may follow. Emitting the
            // anchor without one keeps the words and the round-trip, and points nowhere.
            const href = inline.href === "" ? "" : ` href="${escapeHtmlAttribute(inline.href)}"`;
            return `<a${href}${title}>${inlinesToHtml(inline.children, embed)}</a>`;
        }
        case "image": {
            const title = inline.title === undefined ? "" : ` title="${escapeHtmlAttribute(inline.title)}"`;
            return `<img src="${escapeHtmlAttribute(inline.src)}" alt="${escapeHtmlAttribute(inline.alt)}"${title}${widthAttribute(inline.width)}>`;
        }
        case "embed":
            return embed(inline.ref, false);
        // The character: a mail client or a wiki has never heard of `:tada:`. Our own paste does not
        // come through here — it carries the source (`fragment.ts`) — so the name is not lost.
        case "emoji":
            return escapeHtmlText(inline.char);
        // Written out, because a mail client has no clock of ours. A relative one is written in full
        // too: "in 2 hours" is wrong by the time anybody reads the mail.
        case "timestamp":
            return `<time datetime="${new Date(inline.time).toISOString()}">${escapeHtmlText(formatTimestamp(inline.time, inline.format === "R" ? "f" : inline.format))}</time>`;
        case "break":
            return "<br>";
    }
}

/* ------------------------------------------------------------------ html in */

interface HtmlText {
    type: "text";
    text: string;
}

interface HtmlElement {
    type: "element";
    tag: string;
    attrs: Record<string, string>;
    children: HtmlNode[];
}

type HtmlNode = HtmlText | HtmlElement;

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

const BLOCK_TAGS: ReadonlySet<string> = new Set([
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

function parseHtml(html: string): HtmlNode[] {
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

/**
 * Pasted html is indented and wrapped for the benefit of whoever wrote it; in html that whitespace
 * is one space. `pre` is the exception and is read verbatim.
 */
function collapse(text: string): string {
    return text.replace(/\s+/g, " ");
}

function rawText(node: HtmlNode): string {
    if (node.type === "text") {
        return node.text;
    }
    if (node.tag === "br") {
        return "\n";
    }
    return node.children.map(rawText).join("");
}

const MARKDOWN_SPECIAL = /[\\`*_[\]<~]/g;

function escapeMarkdownText(text: string): string {
    return text.replace(MARKDOWN_SPECIAL, (char) => `\\${char}`);
}

/**
 * A paragraph that starts with `- `, `# `, `> ` or `1. ` would come back as a list, a heading or a
 * quote. Only the first characters of a block can do that, so only they are escaped.
 */
function escapeBlockStart(markdown: string): string {
    return markdown.replace(/^(\s*)([-+]\s|#{1,6}\s|>|\d{1,9}[.)]\s)/, (_whole, space: string, marker: string) => {
        const escapeAt = marker.length >= 2 && /\d/.test(marker[0]!) ? marker.length - 2 : 0;
        return `${space}${marker.slice(0, escapeAt)}\\${marker.slice(escapeAt)}`;
    });
}

function attributeOf(node: HtmlElement, name: string): string | undefined {
    return node.attrs[name];
}

function embedFromElement(node: HtmlElement): string | null {
    const containerId = attributeOf(node, "data-note-embed");
    if (containerId === undefined) {
        return null;
    }
    const mode: EmbedMode = attributeOf(node, "data-note-mode") === "link" ? "link" : "embed";
    const width = widthOf(node);
    // Pasted html never brings the edit flag with it: what arrives from another application is a
    // reference to a container, and "and you may type into it here" is a decision for this document.
    const candidate = encodeEmbed({ containerId, mode, ...(width === undefined ? {} : { width }) });
    // Attributes from foreign html are untrusted: only a real container id becomes a reference, and
    // an element that merely claims to be one is treated as the ordinary element it also is.
    return decodeEmbed(candidate) === null ? null : candidate;
}

function linkDestination(href: string): string {
    return /[\s()]/.test(href) ? `<${href}>` : href;
}

function titleSuffix(title: string | undefined): string {
    return title === undefined || title === "" ? "" : ` "${title.replace(/"/g, '\\"')}"`;
}

/** `node`'s content between two `marker`s, trimmed; nothing at all when the content is empty. */
function delimitedInline(node: HtmlElement, marker: string): string {
    const content = renderInline(node.children).trim();
    return content === "" ? "" : `${marker}${content}${marker}`;
}

/** A `code` element as a code span, fenced longer than any backtick run inside it; nothing when empty. */
function inlineCode(node: HtmlElement): string {
    const content = collapse(node.children.map(rawText).join(""));
    // A span containing a backtick needs a longer fence than the thing it contains.
    const fence = "`".repeat(longestBacktickRun(content) + 1);
    const pad = content.startsWith("`") || content.endsWith("`") ? " " : "";
    return content === "" ? "" : `${fence}${pad}${content}${pad}${fence}`;
}

/** An `a` element as a markdown link, or as its bare content when it has no `href`. */
function inlineLink(node: HtmlElement): string {
    const href = attributeOf(node, "href") ?? "";
    const content = renderInline(node.children).trim();
    return href === "" ? content : `[${content}](${linkDestination(href)}${titleSuffix(attributeOf(node, "title"))})`;
}

/** An `img` element as a markdown image with its width, or as its alt text when it has no `src`. */
function inlineImage(node: HtmlElement): string {
    const src = attributeOf(node, "src") ?? "";
    const alt = attributeOf(node, "alt") ?? "";
    return src === ""
        ? alt
        : `![${alt}](${linkDestination(src)}${titleSuffix(attributeOf(node, "title"))})${encodeWidth(widthOf(node))}`;
}

function renderInline(nodes: readonly HtmlNode[]): string {
    let markdown = "";
    for (const node of nodes) {
        if (node.type === "text") {
            markdown += escapeMarkdownText(collapse(node.text));
            continue;
        }
        const embed = embedFromElement(node);
        if (embed !== null) {
            markdown += embed;
            continue;
        }
        switch (node.tag) {
            case "strong":
            case "b":
                markdown += delimitedInline(node, "**");
                break;
            case "em":
            case "i":
                markdown += delimitedInline(node, "*");
                break;
            case "s":
            case "del":
            case "strike":
                markdown += delimitedInline(node, "~~");
                break;
            case "code":
                markdown += inlineCode(node);
                break;
            case "a":
                markdown += inlineLink(node);
                break;
            case "img":
                markdown += inlineImage(node);
                break;
            // A newline is a line break in this dialect (`ast.ts`), so the backslash form is not needed —
            // and it is not harmless: a chat server or a plain-text mail part shows it as a backslash.
            case "br":
                markdown += "\n";
                break;
            case "input":
                break;
            default:
                markdown += renderInline(node.children);
        }
    }
    return markdown;
}

function longestBacktickRun(text: string): number {
    let longest = 0;
    for (const run of text.match(/`+/g) ?? []) {
        longest = Math.max(longest, run.length);
    }
    return longest;
}

function indent(markdown: string, prefix: string, firstPrefix = prefix): string {
    return markdown
        .split("\n")
        .map((line, index) => {
            const linePrefix = index === 0 ? firstPrefix : prefix;
            return line === "" ? linePrefix.trimEnd() : linePrefix + line;
        })
        .join("\n");
}

function isCheckbox(node: HtmlNode): node is HtmlElement {
    return node.type === "element" && node.tag === "input" && (node.attrs["type"] ?? "") === "checkbox";
}

function renderListItem(item: HtmlElement, marker: string): string {
    let children = item.children;
    const checkbox = children.find((child) => child.type !== "text" || child.text.trim() !== "");
    let task = "";
    if (checkbox && isCheckbox(checkbox)) {
        task = "checked" in checkbox.attrs ? "[x] " : "[ ] ";
        children = children.filter((child) => child !== checkbox);
    }
    const content = renderBlocks(children).join("\n\n");
    return indent(task + content, " ".repeat(marker.length), marker);
}

function renderList(node: HtmlElement, ordered: boolean): string {
    const start = Number.parseInt(attributeOf(node, "start") ?? "1", 10);
    const first = Number.isNaN(start) ? 1 : start;
    const items: string[] = [];
    for (const child of node.children) {
        if (child.type !== "element") {
            continue;
        }
        if (child.tag === "li") {
            items.push(renderListItem(child, ordered ? `${first + items.length}. ` : "- "));
        } else if (child.tag === "ul" || child.tag === "ol") {
            // A list nested directly in a list, without an `li`: indent it under the previous item.
            items.push(indent(renderList(child, child.tag === "ol"), "  "));
        }
    }
    return items.join("\n");
}

/**
 * Pipe syntax is written on the way *in* and never read on the way out, because the dialect has no
 * table (see `dialect.ts`). A pasted `<table>` becomes `| a | b |` here, and `table-import.ts` turns
 * that into a real table container the moment it lands in a document — so the escaping below is the
 * last place in the product where a `|` means anything.
 */
type TableAlign = "left" | "center" | "right" | null;

function tableRows(node: HtmlElement): HtmlElement[] {
    const rows: HtmlElement[] = [];
    const visit = (element: HtmlElement): void => {
        for (const child of element.children) {
            if (child.type !== "element") {
                continue;
            }
            if (child.tag === "tr") {
                rows.push(child);
            } else if (child.tag === "thead" || child.tag === "tbody" || child.tag === "tfoot") {
                visit(child);
            }
        }
    };
    visit(node);
    return rows;
}

function cellAlignment(cell: HtmlElement): TableAlign {
    const style = (attributeOf(cell, "style") ?? "").toLowerCase();
    const attribute = (attributeOf(cell, "align") ?? "").toLowerCase();
    const value = /text-align\s*:\s*(left|center|right)/.exec(style)?.[1] ?? attribute;
    return value === "left" || value === "center" || value === "right" ? value : null;
}

function renderTable(node: HtmlElement): string {
    const rows = tableRows(node);
    if (rows.length === 0) {
        return "";
    }
    const cellsOf = (row: HtmlElement): HtmlElement[] =>
        row.children.filter(
            (child): child is HtmlElement => child.type === "element" && (child.tag === "td" || child.tag === "th")
        );
    // A pipe row is one line, so a `<br>` in a cell is a space rather than the end of the row.
    const text = (cell: HtmlElement): string =>
        renderInline(cell.children)
            .replace(/\s*\n\s*/g, " ")
            .trim()
            .replace(/\|/g, "\\|") || " ";

    const headerCells = cellsOf(rows[0]!);
    const width = Math.max(...rows.map((row) => cellsOf(row).length));
    const pad = (cells: string[]): string[] => {
        while (cells.length < width) {
            cells.push(" ");
        }
        return cells;
    };
    const delimiter = pad(
        headerCells.map((cell) => {
            const alignment = cellAlignment(cell);
            return alignment === "center"
                ? ":---:"
                : alignment === "left"
                  ? ":---"
                  : alignment === "right"
                    ? "---:"
                    : "---";
        })
    ).map((spec) => (spec === " " ? "---" : spec));

    const lines = [`| ${pad(headerCells.map(text)).join(" | ")} |`, `| ${delimiter.join(" | ")} |`];
    for (const row of rows.slice(1)) {
        lines.push(`| ${pad(cellsOf(row).map(text)).join(" | ")} |`);
    }
    return lines.join("\n");
}

function renderPre(node: HtmlElement): string {
    const code = findDescendant(node, "code");
    const classes = code ? (attributeOf(code, "class") ?? "") : "";
    const language = /(?:^|\s)(?:language|lang)-([^\s]+)/.exec(classes)?.[1] ?? "";
    const value = rawText(code ?? node).replace(/\n$/, "");
    const fence = "`".repeat(Math.max(3, longestBacktickRun(value) + 1));
    return `${fence}${language}\n${value}\n${fence}`;
}

function findDescendant(node: HtmlElement, tag: string): HtmlElement | null {
    for (const child of node.children) {
        if (child.type !== "element") {
            continue;
        }
        if (child.tag === tag) {
            return child;
        }
        const found = findDescendant(child, tag);
        if (found) {
            return found;
        }
    }
    return null;
}

function renderBlockElement(node: HtmlElement): string[] {
    // An embed can be a block as well as a span — a picture on its own line, a table in a page —
    // and the reference is on the element itself while its *content* is whatever the renderer drew
    // inside it. Read here, before descending, or a copied embed arrives as the `<img>` it rendered
    // to: a `blob:` URL that means nothing in the document it was pasted into.
    const embed = embedFromElement(node);
    if (embed !== null) {
        return [embed];
    }
    switch (node.tag) {
        case "p":
        case "dt":
        case "dd":
        case "figcaption":
        case "td":
        case "th":
        case "li": {
            const markdown = escapeBlockStart(renderInline(node.children).trim());
            return markdown === "" ? [] : [markdown];
        }
        case "h1":
        case "h2":
        case "h3":
        case "h4":
        case "h5":
        case "h6": {
            const markdown = renderInline(node.children).trim();
            return markdown === "" ? [] : [`${"#".repeat(Number(node.tag[1]))} ${markdown}`];
        }
        case "blockquote": {
            const inner = renderBlocks(node.children).join("\n\n");
            return inner === "" ? [] : [indent(inner, "> ")];
        }
        case "ul":
        case "ol": {
            const list = renderList(node, node.tag === "ol");
            return list === "" ? [] : [list];
        }
        case "pre":
            return [renderPre(node)];
        case "hr":
            return ["---"];
        case "table": {
            const table = renderTable(node);
            return table === "" ? [] : [table];
        }
        default:
            // div, section, article, and anything unknown: transparent, keep the content.
            return renderBlocks(node.children);
    }
}

function renderBlocks(nodes: readonly HtmlNode[]): string[] {
    const blocks: string[] = [];
    let run: HtmlNode[] = [];
    const flush = (): void => {
        if (run.length === 0) {
            return;
        }
        const markdown = escapeBlockStart(renderInline(run).trim());
        run = [];
        if (markdown !== "") {
            blocks.push(markdown);
        }
    };
    for (const node of nodes) {
        if (node.type === "element" && BLOCK_TAGS.has(node.tag)) {
            flush();
            blocks.push(...renderBlockElement(node));
        } else {
            run.push(node);
        }
    }
    flush();
    return blocks;
}

/**
 * Elements that say something plain text cannot: html that has one of them was formatted, and html
 * that has none is only text in a box. Paragraphs, `div`, `br` and `span` are not among them, because
 * those are exactly what a code editor wraps its plain text in to colour it.
 */
const FORMATTING_TAGS: ReadonlySet<string> = new Set([
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "strong",
    "b",
    "em",
    "i",
    "s",
    "del",
    "strike",
    "u",
    "code",
    "pre",
    "a",
    "img",
    "ul",
    "ol",
    "li",
    "blockquote",
    "table",
    "hr",
    "input"
]);

/**
 * Whether pasted html carries formatting of its own, rather than being plain text wrapped in markup.
 *
 * VS Code, a terminal, and most code editors put their text on the clipboard as html too: a `div` per
 * line and a coloured `span` per token. Markdown copied from one of them was converted from that html,
 * which knows nothing of markdown, so every `**`, `#` and `|` arrived escaped. See `readFragment`.
 */
export function htmlCarriesFormatting(html: string): boolean {
    const visit = (nodes: readonly HtmlNode[]): boolean =>
        nodes.some(
            (node) =>
                node.type === "element" &&
                (FORMATTING_TAGS.has(node.tag) || node.attrs["data-note-embed"] !== undefined || visit(node.children))
        );
    return visit(parseHtml(html));
}

/** Turns pasted html into our markdown source. Never throws; unrecognised markup keeps its text. */
export function htmlToMarkdown(html: string): string {
    return renderBlocks(parseHtml(html)).join("\n\n");
}
