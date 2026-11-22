/**
 * A parser for core wikitext (§7.8).
 *
 * §7.8 asks for a **custom renderer** because MediaWiki's own output is unusable here: it is a full
 * page — skin, navigation, edit links, `mw-` classes and a stylesheet that expects to own the
 * document — and Note needs a *fragment* that reads like one of its own documents, inside a shadow
 * root, next to a document's own text. Asking the API for parsed HTML and scrubbing it is the same
 * job done twice and badly; asking for the wikitext and rendering it ourselves is the job done once.
 *
 * So this file turns wikitext into an AST and `markdown.ts` turns that AST into markdown, which is
 * what the mirror stores and what every reader of a `document@1` container already understands. It
 * runs in the **service** and not in the browser: the translation happens once per revision, at
 * mirror time, rather than once per reader per view, and what is stored is then a document like any
 * other. Nothing here touches the DOM or imports Vue, which is what lets it be tested as a function.
 *
 * **Core only, on purpose.** §7.8 puts exotic extensions explicitly out of scope. Templates and
 * anything else unrecognised degrade quietly — dropped, never printed as raw braces — because a
 * mirrored page with `{{Infobox}}` across the top of it is worse than one without.
 */

export interface TextRun {
    kind: "text";
    text: string;
    bold?: boolean;
    italic?: boolean;
}

/** `[[Target]]`, `[[Target|label]]`, `[[Target#Section|label]]`. */
export interface InternalLink {
    kind: "link";
    target: string;
    section?: string;
    label: Inline[];
}

/** `[https://x label]`, `[https://x]`, or a URL sitting bare in the text. */
export interface ExternalLink {
    kind: "external";
    href: string;
    label: string;
}

export interface CodeSpan {
    kind: "code";
    text: string;
}

/** `<nowiki>` — text that reached here already decided not to be markup. */
export interface NowikiSpan {
    kind: "nowiki";
    text: string;
}

/** `<br>`, the one piece of inline HTML that is structure rather than emphasis. */
export interface LineBreak {
    kind: "break";
}

/**
 * `[[File:Diagram.png|thumb|right|200px|A caption]]` — a picture, not a link to one.
 *
 * Only the caption is kept. Everything else in there is MediaWiki's layout language — `thumb`,
 * `right`, `200px`, `border` — and Note has its own opinion about how an embedded file sits in a
 * page, which is the file plugin's, which is the same one a document gets.
 */
export interface FileEmbed {
    kind: "file";
    /** The file name without its namespace: `Diagram.png`. */
    name: string;
    caption: Inline[];
}

export type Inline = TextRun | InternalLink | ExternalLink | CodeSpan | NowikiSpan | LineBreak | FileEmbed;

/** The namespaces that mean "this is a file", in the two spellings core wikitext accepts. */
const FILE_NAMESPACE = /^\s*(?:file|image)\s*:/i;

/**
 * Which of `|`-separated parameters is the caption.
 *
 * MediaWiki's rule is "the last one that is not a known keyword", which is what makes
 * `[[File:x|thumb|200px|The diagram]]` show *The diagram* and `[[File:x|thumb]]` show nothing.
 */
const FILE_KEYWORD =
    /^(?:thumb|thumbnail|frame|framed|frameless|border|right|left|center|centre|none|baseline|sub|super|top|middle|bottom|text-top|text-bottom|upright(?:=[\d.]+)?|\d+x?\d*px|link=.*|alt=.*|lang=.*|page=\d+|class=.*)$/i;

export interface ListItem {
    content: Inline[];
    /** A nested list under this item, from a deeper `*`/`#` prefix. */
    child?: ListBlock;
}

export interface ListBlock {
    kind: "list";
    ordered: boolean;
    items: ListItem[];
}

export interface DefinitionItem {
    /** `; term` — absent when a `:` line stands on its own. */
    term?: Inline[];
    /** `: details`, of which there may be several under one term. */
    details: Inline[][];
}

export interface TableCell {
    header: boolean;
    content: Inline[];
    align?: "left" | "center" | "right";
    colspan?: number;
    rowspan?: number;
}

export type Block =
    | { kind: "heading"; level: number; content: Inline[] }
    | { kind: "paragraph"; content: Inline[] }
    | ListBlock
    | { kind: "definitions"; items: DefinitionItem[] }
    | { kind: "pre"; text: string }
    | { kind: "quote"; content: Inline[] }
    | { kind: "rule" }
    | { kind: "table"; caption?: Inline[]; rows: TableCell[][] };

export interface WikiPageAst {
    blocks: Block[];
    /** `[[Category:X]]`, hoisted out of the prose and shown as chips at the foot of the page. */
    categories: string[];
    /** Set when the whole page is `#REDIRECT [[X]]`; the mirror follows these rather than storing them. */
    redirectTo?: string;
}

const REDIRECT = /^\s*#\s*redirect\s*\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/i;

/**
 * Removes `<!-- … -->`, before anything else looks at the text — which is where MediaWiki's own
 * preprocessor does it, and for the same reason: a comment is not a block or an inline, it is text the
 * page does not have. Parsed as anything, it was a paragraph starting `<!--`, its body as ordinary
 * prose and a paragraph ending `-->`, all of it on screen, which is exactly what commenting a schedule
 * out was meant to prevent.
 *
 * Three details are MediaWiki's and matter:
 *
 * - **A comment that is a whole line takes its line break with it**, so `a⏎<!-- x -->⏎b` is still one
 *   paragraph and a commented-out block between two paragraphs leaves one blank line, not three.
 * - **An unclosed `<!--` runs to the end of the page.** MediaWiki hides the rest rather than printing
 *   the opener, and a mirror that showed what the wiki hides would be the wrong way round.
 * - **`<nowiki>` and `<pre>` are left alone**: a comment written there is being shown, not hidden.
 */
function stripComments(text: string): string {
    return text.replace(
        /(<nowiki>[\s\S]*?<\/nowiki>|<pre>[\s\S]*?<\/pre>)|([ \t]*)<!--[\s\S]*?(?:-->|$)([ \t]*)(\n?)/g,
        (match: string, verbatim: string | undefined, lead: string, trail: string, newline: string, offset: number) => {
            if (verbatim !== undefined) {
                return verbatim;
            }
            // Whether the comment is alone on its line is asked here and not in the pattern: an
            // optional group that matches nothing counts as not having matched at all in JavaScript,
            // so `(^[ \t]*)?` could never say "at the start of a line with no indent".
            const startsLine = offset === 0 || text[offset - 1] === "\n";
            const endsLine = newline !== "" || offset + match.length === text.length;
            return startsLine && endsLine ? "" : `${lead}${trail}${newline}`;
        }
    );
}

/**
 * Removes what core wikitext emits but §7.8 does not ask us to understand.
 *
 * Templates nest, so this loops from the inside out rather than running one non-greedy regex, which
 * would stop at the first `}}` and leave the outer braces stranded in the text.
 */
function stripTemplates(text: string): string {
    let out = text;
    for (let pass = 0; pass < 8; pass += 1) {
        const next = out.replace(/\{\{[^{}]*\}\}/g, "");
        if (next === out) {
            break;
        }
        out = next;
    }
    // Whatever is still unbalanced after eight passes is malformed; drop the braces, keep the words.
    return out.replace(/\{\{|\}\}/g, "");
}

/** Pulls `[[Category:X]]` out of the text and returns it separately. Categories are page metadata. */
function extractCategories(text: string): { text: string; categories: string[] } {
    const categories: string[] = [];
    const stripped = text.replace(/\[\[\s*Category\s*:\s*([^\]|]+)(?:\|[^\]]*)?\]\]\s*/gi, (_match, name: string) => {
        categories.push(name.trim());
        return "";
    });
    return { text: stripped, categories };
}

/** `align="right" colspan="2"` on a table cell or row. Only the attributes that change the layout. */
function parseCellAttributes(raw: string): Pick<TableCell, "align" | "colspan" | "rowspan"> {
    const attrs: Pick<TableCell, "align" | "colspan" | "rowspan"> = {};
    const align = /\balign\s*=\s*"?(left|center|right)"?/i.exec(raw);
    if (align) {
        attrs.align = align[1].toLowerCase() as "left" | "center" | "right";
    }
    const colspan = /\bcolspan\s*=\s*"?(\d+)"?/i.exec(raw);
    if (colspan) {
        attrs.colspan = Number(colspan[1]);
    }
    const rowspan = /\browspan\s*=\s*"?(\d+)"?/i.exec(raw);
    if (rowspan) {
        attrs.rowspan = Number(rowspan[1]);
    }
    return attrs;
}

/**
 * Splits a cell's `attributes | content` on the single pipe that separates them.
 *
 * The pipe only counts when what precedes it looks like attributes — `align="right" | x`. A cell that
 * is prose containing a pipe (`a | b`) has no `=` before it and is left whole, which is the case that
 * makes a naive `split("|")` mangle real tables.
 */
function splitCell(raw: string): { attributes: string; content: string } {
    const pipe = raw.indexOf("|");
    if (pipe === -1) {
        return { attributes: "", content: raw };
    }
    const head = raw.slice(0, pipe);
    if (!/=/.test(head) || /\[|\]/.test(head)) {
        return { attributes: "", content: raw };
    }
    return { attributes: head, content: raw.slice(pipe + 1) };
}

const TOKEN_SOURCE =
    /(<nowiki>[\s\S]*?<\/nowiki>)|(<code>[\s\S]*?<\/code>)|(\[\[[^\]]*\]\])|(\[(?:https?:|mailto:)[^\]]*\])|((?:https?:\/\/)[^\s<>[\]"']+)|('{2,})|(<\/?(?:b|strong|i|em)\s*>)|(<br\s*\/?>)|(<\/?[a-zA-Z][^>]*>)/;

/**
 * What `parseInline` has built so far, and the emphasis in force where its scan has got to. The flags
 * are state rather than nesting because wikitext lets bold and italic overlap.
 */
interface InlineState {
    out: Inline[];
    bold: boolean;
    italic: boolean;
}

/** Appends text in the current emphasis, merging it into the previous run when that has the same. */
function pushText(state: InlineState, value: string): void {
    if (!value) {
        return;
    }
    const previous = state.out[state.out.length - 1];
    if (previous?.kind === "text" && !!previous.bold === state.bold && !!previous.italic === state.italic) {
        previous.text += value;
        return;
    }
    const run: TextRun = { kind: "text", text: value };
    if (state.bold) {
        run.bold = true;
    }
    if (state.italic) {
        run.italic = true;
    }
    state.out.push(run);
}

/** Applies a run of `run` apostrophes: toggles bold, italic or both, printing the ones left over. */
function applyQuotes(state: InlineState, run: number): void {
    // A run of four is an apostrophe followed by bold, which is how `x` is read.
    if (run === 4) {
        pushText(state, "'");
    }
    if (run >= 5) {
        state.bold = !state.bold;
        state.italic = !state.italic;
        // Anything past five is literal apostrophes.
        pushText(state, "'".repeat(run - 5));
    } else if (run === 3 || run === 4) {
        state.bold = !state.bold;
    } else {
        state.italic = !state.italic;
    }
}

/** Applies `<b>`, `<strong>`, `<i>`, `<em>` or their closing tag: sets, rather than toggles, the flag. */
function applyEmphasisTag(state: InlineState, emphasisTag: string): void {
    const closing = emphasisTag[1] === "/";
    if (/b|strong/.test(emphasisTag.replace("/", "").slice(1, -1))) {
        state.bold = !closing;
    } else {
        state.italic = !closing;
    }
}

/**
 * Wikitext's apostrophe rules, which are the ones people get wrong.
 *
 * Five apostrophes is bold *and* italic, three is bold, two is italic, and each is a toggle rather
 * than a delimiter — so an unclosed `'''` styles the rest of the line instead of printing itself.
 * Emphasis is carried as flags on text runs rather than as nested nodes: wikitext lets the two
 * overlap (`'''a''b'''c''`), which is not a tree, and flags represent it exactly where nesting cannot.
 */
function parseInline(text: string): Inline[] {
    const state: InlineState = { out: [], bold: false, italic: false };
    const out = state.out;
    let cursor = 0;

    // A fresh regex per call, not a shared one: this function recurses into a link's label, and a
    // module-level `/g` regex would have the inner call move the outer call's `lastIndex` out from
    // under it — which does not fail, it re-scans forever and eats the heap.
    const token = new RegExp(TOKEN_SOURCE, "g");
    let match: RegExpExecArray | null;
    while ((match = token.exec(text)) !== null) {
        pushText(state, text.slice(cursor, match.index));
        cursor = match.index + match[0].length;

        const [, nowiki, code, internal, external, bare, quotes, emphasisTag, lineBreak, otherTag] = match;
        if (nowiki !== undefined) {
            out.push({ kind: "nowiki", text: nowiki.slice(8, -9) });
        } else if (code !== undefined) {
            out.push({ kind: "code", text: code.slice(6, -7) });
        } else if (internal !== undefined && FILE_NAMESPACE.test(internal.slice(2, -2))) {
            out.push(fileInline(internal));
        } else if (internal !== undefined) {
            out.push(internalLink(internal));
        } else if (external !== undefined) {
            out.push(externalLink(external));
        } else if (bare !== undefined) {
            out.push({ kind: "external", href: bare, label: bare });
        } else if (quotes !== undefined) {
            applyQuotes(state, quotes.length);
        } else if (emphasisTag !== undefined) {
            // Core wikitext allows a little inline HTML, and real wikis use it — MediaWiki's own
            // default main page opens with `<strong>`. Set explicitly rather than toggled, because
            // unlike apostrophes these say which end they are.
            applyEmphasisTag(state, emphasisTag);
        } else if (lineBreak !== undefined) {
            out.push({ kind: "break" });
        } else if (otherTag !== undefined) {
            // Any other tag is dropped and its content kept. Printing it would put `<div>` in the
            // middle of a sentence; obeying it would mean rendering somebody else's HTML, which the
            // renderer exists to avoid.
        }
    }
    pushText(state, text.slice(cursor));
    return out;
}

/** `[[File:…]]`, as a picture: its name, and the caption — the last part that is not a keyword. */
function fileInline(internal: string): Inline {
    const parts = internal.slice(2, -2).split("|");
    const name = parts[0].replace(FILE_NAMESPACE, "").trim().replace(/_/g, " ");
    const caption = parts
        .slice(1)
        .reverse()
        .find((part) => part.trim() && !FILE_KEYWORD.test(part.trim()));
    return { kind: "file", name, caption: caption ? parseInline(caption.trim()) : [] };
}

/** `[[target#section|label]]`, as a link to a page of this wiki. */
function internalLink(internal: string): InternalLink {
    const body = internal.slice(2, -2);
    const pipe = body.indexOf("|");
    const targetPart = pipe === -1 ? body : body.slice(0, pipe);
    const labelPart = pipe === -1 ? "" : body.slice(pipe + 1);
    const hash = targetPart.indexOf("#");
    // A leading colon is MediaWiki for "link to this, rather than doing what naming it
    // usually does": `[[:Category:Internal]]` is a link to the category's page where
    // `[[Category:Internal]]` files this page under it, and `[[:File:X]]` is a link to the
    // picture rather than the picture. It is syntax, so it belongs in neither the title that
    // is looked up nor the words on screen — a category page full of `[[:Category:…]]`
    // cross-references, which is what category pages are mostly made of, otherwise reads as
    // ":Category:Software" and points at a page of that name, which no wiki has.
    const unmarked = (title: string): string => title.replace(/^\s*:/, "").trim();
    const target = unmarked(hash === -1 ? targetPart : targetPart.slice(0, hash));
    const section = hash === -1 ? undefined : targetPart.slice(hash + 1).trim();
    // `[[#Section|label]]` — a link within this page — has no target of its own.
    const label = labelPart.trim() || unmarked(targetPart.replace(/^#/, ""));
    const link: InternalLink = { kind: "link", target, label: parseInline(label) };
    if (section) {
        link.section = section;
    }
    return link;
}

/** `[https://… label]`, as a link out of the wiki; the address is the label when none is given. */
function externalLink(external: string): Inline {
    const body = external.slice(1, -1);
    const space = body.search(/\s/);
    const href = space === -1 ? body : body.slice(0, space);
    const label =
        space === -1
            ? ""
            : body
                  .slice(space + 1)
                  .replace(/\s+/g, " ")
                  .trim();
    return { kind: "external", href, label: label || href };
}

/** `*`, `#` and the nesting depth of a list line, or undefined when the line is not one. */
function listPrefix(line: string): string | undefined {
    const match = /^([*#]+)\s?/.exec(line);
    return match ? match[1] : undefined;
}

/**
 * Builds nested lists from MediaWiki's prefix strings.
 *
 * Depth is the length of the prefix and kind is its last character, so `*#` is an ordered list inside
 * a bulleted one. Consumes lines until the prefixes stop, and returns where it stopped.
 */
function parseList(lines: string[], start: number, depth: number): { block: ListBlock; next: number } {
    const prefix = listPrefix(lines[start].trim()) ?? "*";
    const block: ListBlock = { kind: "list", ordered: prefix[depth] === "#", items: [] };
    let index = start;

    while (index < lines.length) {
        const current = listPrefix(lines[index].trim());
        if (current === undefined || current.length <= depth) {
            break;
        }
        if (current.length > depth + 1) {
            // Deeper than the next level: a nested list hanging off the item just added. A list that
            // opens at `**` with no `*` above it gets an empty item to hang from, which is what
            // MediaWiki draws too.
            const item = block.items[block.items.length - 1] ?? { content: [] as Inline[] };
            if (block.items.length === 0) {
                block.items.push(item);
            }
            const nested = parseList(lines, index, depth + 1);
            item.child = nested.block;
            // A nested pass that consumed nothing would leave `index` where it was and spin here.
            index = Math.max(nested.next, index + 1);
            continue;
        }
        if (current[depth] !== prefix[depth]) {
            // The kind changed at this depth (`*` to `#`): a new list, not a new item.
            break;
        }
        block.items.push({ content: parseInline(lines[index].trim().slice(current.length).trim()) });
        index += 1;
    }
    return { block, next: index };
}

/** `{| ... |}` — the case §7.8 cares about most, because it is where the default output is worst. */
function parseTable(lines: string[], start: number): { block: Block; next: number } {
    const rows: TableCell[][] = [];
    let caption: Inline[] | undefined;
    let current: TableCell[] | undefined;
    let index = start + 1;

    const commit = (): void => {
        if (current && current.length > 0) {
            rows.push(current);
        }
        current = undefined;
    };

    const addCells = (raw: string, header: boolean, separator: string): void => {
        current ??= [];
        for (const piece of raw.split(separator)) {
            const { attributes, content } = splitCell(piece);
            current.push({ header, content: parseInline(content.trim()), ...parseCellAttributes(attributes) });
        }
    };

    while (index < lines.length) {
        const line = lines[index].trim();
        if (line.startsWith("|}")) {
            index += 1;
            break;
        }
        if (line.startsWith("|+")) {
            caption = parseInline(line.slice(2).trim());
        } else if (line.startsWith("|-")) {
            commit();
            current = [];
        } else if (line.startsWith("!")) {
            addCells(line.slice(1), true, "!!");
        } else if (line.startsWith("|")) {
            addCells(line.slice(1), false, "||");
        } else if (line.length > 0 && current && current.length > 0) {
            // A cell's text continued onto the next line.
            const cell = current[current.length - 1];
            cell.content = [...cell.content, { kind: "text", text: " " }, ...parseInline(line)];
        }
        index += 1;
    }
    commit();
    return { block: { kind: "table", caption, rows }, next: index };
}

/**
 * A `<pre>` block from the line that opens it to the one that closes it — or, when it is never closed,
 * to the end of the page.
 */
function parsePre(lines: string[], index: number, trimmed: string): { block: Block; next: number } {
    const body: string[] = [];
    let scan = index;
    const first = trimmed.replace(/^<pre>/, "");
    if (/<\/pre>/.test(first)) {
        body.push(first.replace(/<\/pre>.*$/, ""));
        scan += 1;
    } else {
        if (first) {
            body.push(first);
        }
        scan += 1;
        while (scan < lines.length && !/<\/pre>/.test(lines[scan])) {
            body.push(lines[scan]);
            scan += 1;
        }
        if (scan < lines.length) {
            const tail = lines[scan].replace(/<\/pre>.*$/, "");
            if (tail) {
                body.push(tail);
            }
            scan += 1;
        }
    }
    return { block: { kind: "pre", text: body.join("\n").replace(/^\n+|\n+$/g, "") }, next: scan };
}

/** The leading-space form of preformatted text: every following line that starts with a space. */
function parseIndentedPre(lines: string[], index: number): { block: Block; next: number } {
    const body: string[] = [];
    let scan = index;
    while (scan < lines.length && /^ /.test(lines[scan]) && lines[scan].trim().length > 0) {
        body.push(lines[scan].slice(1));
        scan += 1;
    }
    return { block: { kind: "pre", text: body.join("\n") }, next: scan };
}

/**
 * A run of `;` and `:` lines: a definition list, with any `:` line that comes before a term as a quote
 * of its own, in the order they appear.
 */
function parseDefinitions(lines: string[], index: number): { blocks: Block[]; next: number } {
    const blocks: Block[] = [];
    const items: DefinitionItem[] = [];
    let scan = index;
    while (scan < lines.length && /^[;:]/.test(lines[scan].trim())) {
        const entry = lines[scan].trim();
        const body = entry.slice(1).trim();
        if (entry.startsWith(";")) {
            // `; term : details` on one line is the compact form of two lines.
            const split = body.indexOf(":");
            if (split === -1) {
                items.push({ term: parseInline(body), details: [] });
            } else {
                items.push({
                    term: parseInline(body.slice(0, split).trim()),
                    details: [parseInline(body.slice(split + 1).trim())]
                });
            }
        } else if (items.length > 0) {
            items[items.length - 1].details.push(parseInline(body));
        } else {
            // A `:` with no `;` above it is an indented line, which core renders as a quote.
            blocks.push({ kind: "quote", content: parseInline(body) });
        }
        scan += 1;
    }
    if (items.length > 0) {
        blocks.push({ kind: "definitions", items });
    }
    return { blocks, next: scan };
}

/** A block that is the whole of one line — a heading, or a horizontal rule — if this line is one. */
function singleLineBlock(trimmed: string): Block | undefined {
    const heading = /^(={1,6})\s*(.*?)\s*\1$/.exec(trimmed);
    if (heading) {
        return { kind: "heading", level: heading[1].length, content: parseInline(heading[2]) };
    }
    if (/^-{4,}$/.test(trimmed)) {
        return { kind: "rule" };
    }
    return undefined;
}

/**
 * The block that starts at this line, when it is anything but paragraph prose: the parsed block(s)
 * and the index of the line after them. Undefined means the line belongs to the current paragraph.
 * Pure, like every parser it dispatches to.
 */
function blockAt(lines: string[], index: number): { blocks: Block[]; next: number } | undefined {
    const line = lines[index];
    const trimmed = line.trim();

    // `<pre>` and the leading-space form both mean "this is not markup, keep the spacing".
    if (/^<pre>/.test(trimmed)) {
        const pre = parsePre(lines, index, trimmed);
        return { blocks: [pre.block], next: pre.next };
    }

    if (/^ \S/.test(line) && !line.startsWith("  ")) {
        const pre = parseIndentedPre(lines, index);
        return { blocks: [pre.block], next: pre.next };
    }

    const single = singleLineBlock(trimmed);
    if (single) {
        return { blocks: [single], next: index + 1 };
    }

    if (trimmed.startsWith("{|")) {
        const table = parseTable(lines, index);
        return { blocks: [table.block], next: table.next };
    }

    if (listPrefix(trimmed) !== undefined) {
        const list = parseList(lines, index, 0);
        return { blocks: [list.block], next: list.next };
    }

    if (/^[;:]/.test(trimmed)) {
        return parseDefinitions(lines, index);
    }
    return undefined;
}

/** Wikitext in, AST out. Pure — no DOM, no Vue, no network. */
export function parseWikitext(raw: string): WikiPageAst {
    const source = stripComments(raw.replace(/\r\n?/g, "\n"));
    const redirect = REDIRECT.exec(source);
    if (redirect) {
        return { blocks: [], categories: [], redirectTo: redirect[1].trim() };
    }

    const extracted = extractCategories(stripTemplates(source));
    const lines = extracted.text.replace(/\r\n?/g, "\n").split("\n");
    const blocks: Block[] = [];
    let paragraph: string[] = [];

    const flush = (): void => {
        if (paragraph.length === 0) {
            return;
        }
        const text = paragraph.join(" ").trim();
        paragraph = [];
        if (text) {
            blocks.push({ kind: "paragraph", content: parseInline(text) });
        }
    };

    let index = 0;
    while (index < lines.length) {
        const trimmed = lines[index].trim();

        if (trimmed.length === 0) {
            flush();
            index += 1;
            continue;
        }

        const block = blockAt(lines, index);
        if (block) {
            flush();
            blocks.push(...block.blocks);
            index = block.next;
            continue;
        }

        paragraph.push(trimmed);
        index += 1;
    }
    flush();

    return { blocks, categories: extracted.categories, redirectTo: undefined };
}

/**
 * Calls `visit` on every run of inline content in the page, in document order: headings, paragraphs,
 * quotes, list items (an item before its nested list), definition terms before their details, and
 * table cells — preceded by the table's caption only when `captions` is true.
 */
function forEachInlineRun(ast: WikiPageAst, captions: boolean, visit: (nodes: Inline[]) => void): void {
    const walkList = (list: ListBlock): void => {
        for (const item of list.items) {
            visit(item.content);
            if (item.child) {
                walkList(item.child);
            }
        }
    };
    for (const block of ast.blocks) {
        switch (block.kind) {
            case "heading":
            case "paragraph":
            case "quote":
                visit(block.content);
                break;
            case "list":
                walkList(block);
                break;
            case "definitions":
                for (const item of block.items) {
                    if (item.term) {
                        visit(item.term);
                    }
                    item.details.forEach(visit);
                }
                break;
            case "table":
                if (captions && block.caption) {
                    visit(block.caption);
                }
                for (const row of block.rows) {
                    for (const cell of row) {
                        visit(cell.content);
                    }
                }
                break;
            case "pre":
            case "rule":
                break;
        }
    }
}

/** Every file this page embeds, for the mirror to fetch and turn into file containers. */
export function embeddedFiles(ast: WikiPageAst): string[] {
    const names = new Set<string>();
    const walk = (nodes: Inline[]): void => {
        for (const node of nodes) {
            if (node.kind === "file") {
                names.add(node.name);
                walk(node.caption);
            } else if (node.kind === "link") {
                walk(node.label);
            }
        }
    };
    forEachInlineRun(ast, false, walk);
    return [...names];
}

/** Every page this one links to, for the mirror's "what else should I fetch" pass. */
export function linkedPages(ast: WikiPageAst): string[] {
    const targets = new Set<string>();
    const walk = (nodes: Inline[]): void => {
        for (const node of nodes) {
            if (node.kind === "link") {
                if (node.target) {
                    targets.add(node.target);
                }
                walk(node.label);
            }
        }
    };
    forEachInlineRun(ast, true, walk);
    return [...targets];
}
