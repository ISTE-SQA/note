import type { EmbedMode } from "./embeds.js";
import { decodeEmbed, encodeEmbed } from "./embeds.js";
import { encodeWidth, readWidth } from "./options.js";
import { BLOCK_TAGS, type HtmlElement, type HtmlNode } from "./html-parse.js";

/**
 * The parsed tree of a paste written out as our markdown source.
 *
 * A module of its own because it is the half of the way in that knows the dialect: what each element
 * becomes, what has to be escaped so that it does not come back as something else, and how a pasted
 * `<table>` turns into pipe rows. It reads the tree `html-parse.ts` builds and never sees markup.
 */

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

function widthOf(node: HtmlElement): number | undefined {
    return readWidth(new Map([["width", attributeOf(node, "data-note-width") ?? ""]]));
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

/** Renders a run of sibling nodes as markdown blocks, one string per block, empty blocks left out. */
export function renderBlocks(nodes: readonly HtmlNode[]): string[] {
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
