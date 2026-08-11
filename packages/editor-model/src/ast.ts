import type { SyntaxNode } from "@lezer/common";
import { isBlockLevelEmbed, parseMarkdown } from "./dialect.js";
import type { EmbedRef } from "./embeds.js";
import { embedRefFromNode } from "./embeds.js";
import { decodeEntities } from "./entities.js";
import { safeUrl } from "./urls.js";

/**
 * A plain, structurally-typed document tree, produced once from the lezer tree and then used by
 * everything that is not the editor itself: the read-only renderer, the html/clipboard projection,
 * the text projection, export. Lezer trees are neither serialisable nor pleasant to render from —
 * they are a flat sequence of nodes with markup nodes interleaved, and every consumer would
 * otherwise repeat the same "skip the marks, find the content range" walk.
 *
 * Every node keeps its source `from`/`to`. That is the whole reason this can back a live editor:
 * a rendered node maps to a source range, so clicking one places the cursor, and a decoration knows
 * exactly what it is hiding.
 */

export interface Span {
    from: number;
    to: number;
}

export type Inline = Span &
    (
        | { kind: "text"; value: string }
        | { kind: "strong" | "emphasis" | "strike"; children: Inline[] }
        | { kind: "code"; value: string }
        | { kind: "link"; href: string; title?: string; children: Inline[] }
        | { kind: "image"; src: string; alt: string; title?: string }
        | { kind: "embed"; ref: EmbedRef }
        | { kind: "break" }
    );

export type ListItem = Span & {
    checked?: boolean;
    children: Block[];
};

export type TableAlign = "left" | "center" | "right" | null;

export type Block = Span &
    (
        | { kind: "paragraph"; children: Inline[] }
        | { kind: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; children: Inline[] }
        | { kind: "blockquote"; children: Block[] }
        | { kind: "list"; ordered: boolean; start?: number; items: ListItem[] }
        | { kind: "code"; language?: string; value: string }
        | { kind: "table"; header: Inline[][]; align: TableAlign[]; rows: Inline[][][] }
        | { kind: "embed"; ref: EmbedRef }
        | { kind: "thematicBreak" }
    );

export interface DocumentAst {
    blocks: Block[];
}

/**
 * Nodes that carry markup rather than content. They are dropped wherever inline content is
 * collected; the content between them is what the reader sees.
 */
const MARKS: ReadonlySet<string> = new Set([
    "EmphasisMark",
    "StrikethroughMark",
    "CodeMark",
    "LinkMark",
    "LinkTitle",
    "LinkLabel",
    "HeaderMark",
    "QuoteMark",
    "ListMark",
    "TaskMarker",
    "TableDelimiter",
    "CodeInfo",
    "CodeText"
]);

export function toAst(source: string): DocumentAst {
    return { blocks: blocksIn(parseMarkdown(source).topNode, source) };
}

function childNamed(node: SyntaxNode, name: string): SyntaxNode | null {
    for (let child = node.firstChild; child; child = child.nextSibling) {
        if (child.name === name) {
            return child;
        }
    }
    return null;
}

function textOf(node: SyntaxNode | null, source: string): string {
    return node ? source.slice(node.from, node.to) : "";
}

function pushText(out: Inline[], source: string, from: number, to: number): void {
    if (to > from) {
        out.push({ kind: "text", from, to, value: source.slice(from, to) });
    }
}

/**
 * Adjacent text runs are joined so that the same prose is the same node however it was written —
 * `a\*b` and `a*b` differ in the source but not in what they say, and consumers comparing documents
 * (round-trip tests, dirty checks) should not see a difference either.
 */
function mergeText(inlines: Inline[]): Inline[] {
    const out: Inline[] = [];
    for (const inline of inlines) {
        const previous = out[out.length - 1];
        if (inline.kind === "text" && previous && previous.kind === "text") {
            out[out.length - 1] = {
                kind: "text",
                from: previous.from,
                to: inline.to,
                value: previous.value + inline.value
            };
        } else {
            out.push(inline);
        }
    }
    return out;
}

/** Drops the whitespace a marker leaves behind (`# ` before a heading, `[x] ` before a task). */
function trimEdges(inlines: Inline[]): Inline[] {
    const out = inlines.slice();
    const first = out[0];
    if (first && first.kind === "text") {
        const value = first.value.replace(/^\s+/, "");
        out[0] = { kind: "text", from: first.to - value.length, to: first.to, value };
    }
    const lastIndex = out.length - 1;
    const last = out[lastIndex];
    if (last && last.kind === "text") {
        const value = last.value.replace(/\s+$/, "");
        out[lastIndex] = { kind: "text", from: last.from, to: last.from + value.length, value };
    }
    return out.filter((inline) => inline.kind !== "text" || inline.value.length > 0);
}

function collectInlines(parent: SyntaxNode, source: string, from: number, to: number): Inline[] {
    const out: Inline[] = [];
    let pos = from;
    for (let child = parent.firstChild; child; child = child.nextSibling) {
        if (child.to <= from) {
            continue;
        }
        if (child.from >= to) {
            break;
        }
        pushText(out, source, pos, Math.min(child.from, to));
        pos = Math.max(pos, Math.min(child.to, to));
        if (MARKS.has(child.name)) {
            continue;
        }
        const inline = inlineFromNode(child, source);
        if (inline) {
            out.push(inline);
        }
    }
    pushText(out, source, pos, to);
    return mergeText(out);
}

/** The content of a link or image: everything between the opening bracket and its closing `]`. */
function bracketContent(node: SyntaxNode, source: string): Span {
    let open: SyntaxNode | null = null;
    for (let child = node.firstChild; child; child = child.nextSibling) {
        if (child.name !== "LinkMark") {
            continue;
        }
        if (!open) {
            open = child;
        } else if (source.slice(child.from, child.to) === "]") {
            return { from: open.to, to: child.from };
        }
    }
    return { from: open ? open.to : node.from, to: node.to };
}

/** `"a title"` or `(a title)` — the delimiters are part of the node, the title is not. */
function linkTitle(node: SyntaxNode, source: string): string | undefined {
    const title = childNamed(node, "LinkTitle");
    if (!title) {
        return undefined;
    }
    return decodeEntities(source.slice(title.from + 1, title.to - 1));
}

function linkHref(node: SyntaxNode, source: string): string {
    const url = childNamed(node, "URL");
    const raw = textOf(url, source);
    const inner = raw.startsWith("<") && raw.endsWith(">") ? raw.slice(1, -1) : raw;
    return decodeEntities(inner.replace(/\\(?=[!-/:-@[-`{-~])/g, ""));
}

function inlineFromNode(node: SyntaxNode, source: string): Inline | null {
    const span: Span = { from: node.from, to: node.to };
    switch (node.name) {
        case "Emphasis":
            return { kind: "emphasis", ...span, children: collectInlines(node, source, node.from, node.to) };
        case "StrongEmphasis":
            return { kind: "strong", ...span, children: collectInlines(node, source, node.from, node.to) };
        case "Strikethrough":
            return { kind: "strike", ...span, children: collectInlines(node, source, node.from, node.to) };
        case "InlineCode": {
            const open = node.firstChild;
            const close = node.lastChild;
            const from = open ? open.to : node.from;
            const to = close && close !== open ? close.from : node.to;
            return { kind: "code", ...span, value: source.slice(from, to) };
        }
        case "Link": {
            const content = bracketContent(node, source);
            const title = linkTitle(node, source);
            return {
                kind: "link",
                ...span,
                // An unsafe scheme leaves the label but takes the destination away: every renderer
                // treats an empty `href` as "text that was written as a link", which is what a reader
                // needs to see. Dropping the whole node would silently delete words from a document.
                href: safeUrl(linkHref(node, source)) ?? "",
                ...(title === undefined ? {} : { title }),
                children: collectInlines(node, source, content.from, content.to)
            };
        }
        case "Autolink":
        case "URL": {
            const href = decodeEntities(source.slice(node.from, node.to).replace(/^<|>$/g, ""));
            const safe = safeUrl(href);
            if (!safe) {
                return { kind: "text", ...span, value: href };
            }
            return {
                kind: "link",
                ...span,
                href: safe,
                children: [{ kind: "text", from: node.from, to: node.to, value: href }]
            };
        }
        case "Image": {
            const content = bracketContent(node, source);
            const title = linkTitle(node, source);
            const alt = decodeEntities(source.slice(content.from, content.to));
            const src = safeUrl(linkHref(node, source));
            // An image is nothing but its source, so an unsafe one degrades to the alt text rather
            // than to an element pointing at a URL no renderer is allowed to fetch.
            if (!src) {
                return { kind: "text", ...span, value: alt };
            }
            return {
                kind: "image",
                ...span,
                src,
                alt,
                ...(title === undefined ? {} : { title })
            };
        }
        case "Embed": {
            const ref = embedRefFromNode(node, source);
            return ref ? { kind: "embed", ...span, ref } : null;
        }
        case "HardBreak":
            return { kind: "break", ...span };
        case "Escape":
            return { kind: "text", ...span, value: source.slice(node.from + 1, node.to) };
        case "Entity":
            return { kind: "text", ...span, value: decodeEntities(source.slice(node.from, node.to)) };
        default:
            // Inline html and anything a future extension adds: keep the characters, lose nothing.
            return { kind: "text", ...span, value: source.slice(node.from, node.to) };
    }
}

function headingLevel(name: string): 1 | 2 | 3 | 4 | 5 | 6 | null {
    const match = /^(?:ATXHeading|SetextHeading)([1-6])$/.exec(name);
    return match ? (Number(match[1]) as 1 | 2 | 3 | 4 | 5 | 6) : null;
}

function codeValue(node: SyntaxNode, source: string): string {
    // Fenced code is one `CodeText`; an indented block is one per line, already stripped of indent.
    let value = "";
    for (let child = node.firstChild; child; child = child.nextSibling) {
        if (child.name === "CodeText") {
            value += source.slice(child.from, child.to);
        }
    }
    return value;
}

function cellsOf(row: SyntaxNode, source: string): Inline[][] {
    const cells: Inline[][] = [];
    for (let cell = row.firstChild; cell; cell = cell.nextSibling) {
        if (cell.name === "TableCell") {
            cells.push(collectInlines(cell, source, cell.from, cell.to));
        }
    }
    return cells;
}

function alignmentsOf(delimiter: string): TableAlign[] {
    const parts = delimiter.split("|");
    if (parts[0]!.trim() === "") {
        parts.shift();
    }
    if (parts.length > 0 && parts[parts.length - 1]!.trim() === "") {
        parts.pop();
    }
    return parts.map((part) => {
        const spec = part.trim();
        const left = spec.startsWith(":");
        const right = spec.endsWith(":");
        return left && right ? "center" : left ? "left" : right ? "right" : null;
    });
}

function tableBlock(node: SyntaxNode, source: string): Block {
    const header = childNamed(node, "TableHeader");
    const rows: Inline[][][] = [];
    let align: TableAlign[] = [];
    for (let child = node.firstChild; child; child = child.nextSibling) {
        if (child.name === "TableRow") {
            rows.push(cellsOf(child, source));
        } else if (child.name === "TableDelimiter") {
            align = alignmentsOf(source.slice(child.from, child.to));
        }
    }
    return {
        kind: "table",
        from: node.from,
        to: node.to,
        header: header ? cellsOf(header, source) : [],
        align,
        rows
    };
}

function listItem(node: SyntaxNode, source: string): ListItem {
    const item: ListItem = { from: node.from, to: node.to, children: [] };
    for (let child = node.firstChild; child; child = child.nextSibling) {
        if (child.name === "ListMark") {
            continue;
        }
        if (child.name === "Task") {
            // A task is a paragraph whose marker happens to be a checkbox.
            const marker = childNamed(child, "TaskMarker");
            item.checked = /\[[xX]\]/.test(textOf(marker, source));
            item.children.push({
                kind: "paragraph",
                from: child.from,
                to: child.to,
                children: trimEdges(collectInlines(child, source, child.from, child.to))
            });
            continue;
        }
        const block = blockFromNode(child, source);
        if (block) {
            item.children.push(block);
        }
    }
    return item;
}

function listBlock(node: SyntaxNode, source: string): Block {
    const ordered = node.name === "OrderedList";
    const items: ListItem[] = [];
    let start: number | undefined;
    for (let child = node.firstChild; child; child = child.nextSibling) {
        if (child.name !== "ListItem") {
            continue;
        }
        if (ordered && start === undefined) {
            const number = Number.parseInt(textOf(childNamed(child, "ListMark"), source), 10);
            start = Number.isNaN(number) ? 1 : number;
        }
        items.push(listItem(child, source));
    }
    return {
        kind: "list",
        from: node.from,
        to: node.to,
        ordered,
        ...(start === undefined ? {} : { start }),
        items
    };
}

function paragraphBlock(node: SyntaxNode, source: string): Block {
    const embed = childNamed(node, "Embed");
    if (embed && isBlockLevelEmbed(embed, source)) {
        const ref = embedRefFromNode(embed, source);
        if (ref) {
            return { kind: "embed", from: node.from, to: node.to, ref };
        }
    }
    return {
        kind: "paragraph",
        from: node.from,
        to: node.to,
        children: collectInlines(node, source, node.from, node.to)
    };
}

function blockFromNode(node: SyntaxNode, source: string): Block | null {
    const level = headingLevel(node.name);
    if (level !== null) {
        return {
            kind: "heading",
            from: node.from,
            to: node.to,
            level,
            children: trimEdges(collectInlines(node, source, node.from, node.to))
        };
    }
    switch (node.name) {
        case "Paragraph":
            return paragraphBlock(node, source);
        case "Blockquote":
            return { kind: "blockquote", from: node.from, to: node.to, children: blocksIn(node, source) };
        case "BulletList":
        case "OrderedList":
            return listBlock(node, source);
        case "FencedCode":
        case "CodeBlock": {
            const info = textOf(childNamed(node, "CodeInfo"), source).trim();
            return {
                kind: "code",
                from: node.from,
                to: node.to,
                ...(info === "" ? {} : { language: info }),
                value: codeValue(node, source)
            };
        }
        case "Table":
            return tableBlock(node, source);
        case "HorizontalRule":
            return { kind: "thematicBreak", from: node.from, to: node.to };
        // A link definition renders as nothing; turning it into visible prose would be worse than
        // dropping the shorthand it defines.
        case "LinkReference":
        case "CommentBlock":
        case "ProcessingInstructionBlock":
            return null;
        default: {
            const text = source.slice(node.from, node.to);
            if (text.trim() === "") {
                return null;
            }
            // Html blocks and anything a future extension adds: one paragraph of literal text.
            return {
                kind: "paragraph",
                from: node.from,
                to: node.to,
                children: [{ kind: "text", from: node.from, to: node.to, value: text }]
            };
        }
    }
}

function blocksIn(parent: SyntaxNode, source: string): Block[] {
    const blocks: Block[] = [];
    for (let child = parent.firstChild; child; child = child.nextSibling) {
        if (MARKS.has(child.name)) {
            continue;
        }
        const block = blockFromNode(child, source);
        if (block) {
            blocks.push(block);
        }
    }
    return blocks;
}
