import type { SyntaxNode } from "@lezer/common";
import { isBlockLevelEmbed, parseMarkdown } from "./dialect.js";
import type { EmbedRef } from "./embeds.js";
import { embedRefFromNode } from "./embeds.js";
import { emojiNamed } from "./emoji.js";
import { decodeEntities } from "./entities.js";
import { widthTail } from "./options.js";
import { matchTimestamp, type TimestampFormat } from "./timestamp.js";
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
        /** `width` is a percentage of the space the picture is offered — see `options.ts`. */
        | { kind: "image"; src: string; alt: string; title?: string; width?: number }
        | { kind: "embed"; ref: EmbedRef }
        /** `:tada:` — `name` is the canonical one even when an alternate was written. */
        | { kind: "emoji"; name: string; char: string }
        /** `<t:…:R>` — `time` in epoch milliseconds (`timestamp.ts`). */
        | { kind: "timestamp"; time: number; format: TimestampFormat }
        | { kind: "break" }
    );

export type ListItem = Span & {
    checked?: boolean;
    children: Block[];
};

export type Block = Span &
    (
        | { kind: "paragraph"; children: Inline[] }
        | { kind: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; children: Inline[] }
        | { kind: "blockquote"; children: Block[] }
        | { kind: "list"; ordered: boolean; start?: number; items: ListItem[] }
        | { kind: "code"; language?: string; value: string }
        | { kind: "embed"; ref: EmbedRef }
        | { kind: "thematicBreak" }
    );

export interface DocumentAst {
    blocks: Block[];
}

/** An autolink with no scheme that is an address: no `:` or `/` before the `@`, a dot after it. */
const EMAIL = /^[^\s:/@]+@[^\s@/]+\.[^\s@/]+$/;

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
    "CodeInfo",
    "CodeText"
]);

/** Parses markdown in Note's dialect into the block/inline tree the renderers and projections walk. */
export function toAst(source: string): DocumentAst {
    return { blocks: blocksIn(parseMarkdown(source).topNode, source) };
}

/**
 * The same markdown with every picture's `{width=…}` taken off, for text that is **leaving**.
 *
 * The tail is this dialect's and nobody else's (`options.ts`). Rendered by a chat server or a mail
 * client it is four characters of punctuation and a number printed under a photograph — the same kind
 * of noise a link into this instance was, and removed for the same reason (ADR 0025). What the
 * recipient gets is a picture at whatever width their client draws pictures.
 *
 * Parsed rather than scanned, so that `![a](b){width=1}` written *inside a code fence* is left alone:
 * it is text about the syntax, not an instance of it.
 */
export function stripWidths(source: string): string {
    const cuts: Span[] = [];
    const cursor = parseMarkdown(source).cursor();
    do {
        if (cursor.name === "Image") {
            const tail = widthTail(source, cursor.to);
            if (tail) {
                cuts.push({ from: cursor.to, to: tail.to });
            }
        }
    } while (cursor.next());

    let text = source;
    // From the end, so each cut leaves every earlier offset valid.
    for (const cut of cuts.reverse()) {
        text = text.slice(0, cut.from) + text.slice(cut.to);
    }
    return text;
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
    // A line break with nothing on one side of it is the end of a setext heading's text, not a line.
    while (out[0]?.kind === "break") {
        out.shift();
    }
    while (out[out.length - 1]?.kind === "break") {
        out.pop();
    }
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
        if (!inline) {
            continue;
        }
        // A picture's width is written after it — `![alt](src){width=60}` — and markdown has no node
        // for that, so the tail is claimed here, where the text after the node is still in reach.
        // Claiming it means two things: the option list is not printed as prose, and the picture's
        // span covers it, so anything mapping this node back to the source (the editor's decorations,
        // an edit that rewrites the width) is given the whole construct rather than half of it.
        if (inline.kind === "image" && pos < to) {
            const tail = widthTail(source, pos);
            if (tail && tail.to <= to) {
                out.push({ ...inline, to: tail.to, width: tail.width });
                pos = tail.to;
                continue;
            }
        }
        out.push(inline);
    }
    pushText(out, source, pos, to);
    return splitLines(mergeText(out));
}

/**
 * A newline inside a paragraph is a line break, not a space.
 *
 * CommonMark calls it a soft break and lets a renderer draw it as whitespace, which is what every
 * projection here did: the text kept its `\n`, and HTML collapsed it. But nobody writing in this
 * editor soft-wraps by hand — the editor shows the line they typed on its own line — and the places
 * that read these nodes are a chat transcript, a mail body and a message box whose Shift-Enter
 * exists to start a new line. A reply typed as three lines arrived as one, in the transcript and in
 * the recipient's inbox alike. So the break is made here, once, for every renderer.
 *
 * The indentation or quote marker that continues the line is not part of the words on it.
 */
function splitLines(inlines: Inline[]): Inline[] {
    const out: Inline[] = [];
    for (const inline of inlines) {
        if (inline.kind !== "text" || !inline.value.includes("\n")) {
            out.push(inline);
            continue;
        }
        const newline = /[ \t]*\n[ \t]*/g;
        let last = 0;
        for (let match = newline.exec(inline.value); match; match = newline.exec(inline.value)) {
            if (match.index > last) {
                const from = inline.from + last;
                out.push({
                    kind: "text",
                    from,
                    to: inline.from + match.index,
                    value: inline.value.slice(last, match.index)
                });
            }
            const end = match.index + match[0].length;
            out.push({ kind: "break", from: inline.from + match.index, to: inline.from + end });
            last = end;
        }
        if (last < inline.value.length) {
            out.push({ kind: "text", from: inline.from + last, to: inline.to, value: inline.value.slice(last) });
        }
    }
    return out;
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

/** An inline that only wraps the inlines inside `node`: emphasis, strong or strikethrough. */
function wrappingInline(kind: "strong" | "emphasis" | "strike", node: SyntaxNode, source: string, span: Span): Inline {
    return { kind, ...span, children: collectInlines(node, source, node.from, node.to) };
}

/** The inline a syntax node stands for; null for an embed that does not parse. */
function inlineFromNode(node: SyntaxNode, source: string): Inline | null {
    const span: Span = { from: node.from, to: node.to };
    switch (node.name) {
        case "Emphasis":
            return wrappingInline("emphasis", node, source, span);
        case "StrongEmphasis":
            return wrappingInline("strong", node, source, span);
        case "Strikethrough":
            return wrappingInline("strike", node, source, span);
        case "InlineCode":
            return inlineCode(node, source, span);
        case "Link":
            return inlineLink(node, source, span);
        case "Autolink":
        case "URL":
            return inlineAutolink(node, source, span);
        case "Image":
            return inlineImage(node, source, span);
        case "Embed": {
            const ref = embedRefFromNode(node, source);
            return ref ? { kind: "embed", ...span, ref } : null;
        }
        case "Emoji": {
            const emoji = emojiNamed(source.slice(node.from, node.to));
            return emoji
                ? { kind: "emoji", ...span, name: emoji.name, char: emoji.char }
                : { kind: "text", ...span, value: source.slice(node.from, node.to) };
        }
        case "Timestamp": {
            const match = matchTimestamp(source.slice(node.from, node.to));
            return match
                ? { kind: "timestamp", ...span, time: match.time, format: match.format }
                : { kind: "text", ...span, value: source.slice(node.from, node.to) };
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

/** Inline code: the text between the backtick runs. */
function inlineCode(node: SyntaxNode, source: string, span: Span): Inline {
    const open = node.firstChild;
    const close = node.lastChild;
    const from = open ? open.to : node.from;
    const to = close && close !== open ? close.from : node.to;
    return { kind: "code", ...span, value: source.slice(from, to) };
}

/** A `[label](href "title")` link, with an unsafe destination taken away. */
function inlineLink(node: SyntaxNode, source: string, span: Span): Inline {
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

/** An autolink or a bare URL: a link to itself, or plain text when it is not safe to follow. */
function inlineAutolink(node: SyntaxNode, source: string, span: Span): Inline {
    const href = decodeEntities(source.slice(node.from, node.to).replace(/^<|>$/g, ""));
    // `<alice@note.test>` is CommonMark's email autolink, and its destination is `mailto:`.
    // Taken verbatim it was a relative URL, which a mail client resolves to nothing — every
    // address in a quoted mail header went out as a link that went nowhere.
    const safe = safeUrl(EMAIL.test(href) ? `mailto:${href}` : href);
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

/** An image, or its alt text when its source is not safe to fetch. */
function inlineImage(node: SyntaxNode, source: string, span: Span): Inline {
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
        case "FencedCode": {
            const info = textOf(childNamed(node, "CodeInfo"), source).trim();
            return {
                kind: "code",
                from: node.from,
                to: node.to,
                ...(info === "" ? {} : { language: info }),
                value: codeValue(node, source)
            };
        }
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
