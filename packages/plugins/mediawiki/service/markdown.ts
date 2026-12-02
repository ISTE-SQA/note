import type { Block, Inline, ListBlock, TableCell, WikiPageAst } from "./wikitext.js";

/**
 * Wikitext's AST as **markdown**, which is what a mirrored page is stored as.
 *
 * A mirrored page has to read like a document, and people have to be able to copy out of it into their
 * own documents. The first attempt stored the wikitext itself and rendered it with a renderer of this
 * plugin's own — which looked right and was wrong underneath, because a `mediawiki-page` declares
 * `document@1`, and a `document@1` container holds *markdown source* (ADR 0001). Everything the
 * platform derives without asking a plugin reads it that way: the section rows under a page
 * (ADR 0011), the text projection behind search and the agent, the export. Wikitext in that slot
 * meant a page whose sections were its numbered list — `# Collect` is a heading in markdown and a
 * list item in wikitext — and a search index full of `'''`.
 *
 * So the translation happens here, once, at mirror time, and everything downstream is a document
 * like any other: the same renderer, the same sections, the same clipboard.
 *
 * **What does not survive the crossing** is stated rather than hidden:
 *
 * - **Cell spans.** Markdown has no `colspan`, so a spanned cell becomes itself and the empty cells
 *   it was covering. The row still has the right number of columns, which is what keeps a table a
 *   table.
 * - **Definition lists.** `; term / : detail` becomes a bullet whose term is bold. Markdown has no
 *   `<dl>`, and a heading-per-term would put "Collect" in the page's outline as a section.
 * - **A table caption** becomes an italic line above the table, because the pipe table it is a
 *   caption for is itself only an import format (see below).
 *
 * **Tables are pipe tables**, which the platform calls an import format rather than a container
 * (`dialect.ts`): pasting one into a document turns it into a real `table@1`. That is exactly the
 * behaviour wanted from a mirror — copy the comparison table out of the wiki, paste it into your
 * notes, get a table you can edit — and it is why the wiki's own renderer draws pipe rows itself
 * instead of the platform's renderer being taught about them.
 */

export interface MarkdownOptions {
    /** The URL of a page on the wiki, by title: internal links keep pointing at where the page is written. */
    pageUrl: (title: string) => string;
    /** This page's own URL, so `[[#Section]]` has somewhere to go. */
    selfUrl?: string;
    /** The container mirroring `[[File:name]]`, when the mirror stored one. */
    fileEmbed?: (name: string) => string | undefined;
    /** The URL of a file's description page, for a file that could not be mirrored. */
    fileUrl?: (name: string) => string;
}

/**
 * Characters that would otherwise be read as markup when the page is parsed back.
 *
 * `|` is in here because a cell's text is written between pipes, and `!` because `![` opens an image
 * — neither is markup in wikitext, and both are one keystroke away from being markup here.
 */
function escapeText(value: string): string {
    return value.replace(/([\\`*_[\]|<>])/g, "\\$1").replace(/!(?=\[)/g, "\\!");
}

/** A line that would open a block if it started one: only ever applied to the first line of a paragraph. */
function guardLineStart(value: string): string {
    return value.replace(/^(\s*)([#>+=-]|\d+[.)])/, "$1\\$2");
}

/**
 * Emphasis, with the spaces left outside it.
 *
 * `** bold **` is not bold in markdown — the delimiters have to touch the words — and wikitext runs
 * routinely end in a space because the apostrophes toggle mid-sentence.
 */
function emphasise(text: string, bold: boolean, italic: boolean): string {
    if (!bold && !italic) {
        return text;
    }
    const core = text.trim();
    if (!core) {
        return text;
    }
    const marks = bold && italic ? "***" : bold ? "**" : "*";
    const leading = text.slice(0, text.indexOf(core[0]));
    const trailing = text.slice(leading.length + core.length);
    return `${leading}${marks}${core}${marks}${trailing}`;
}

/**
 * A link destination, in the form markdown can read it back from.
 *
 * Parentheses are left alone when they balance — `Note_(software)` is how a wiki URL is written and
 * percent-encoding it would make every link in a copied page unreadable — and the angle-bracket form
 * carries the rest.
 */
function destination(url: string): string {
    const balanced = (url.match(/\(/g) ?? []).length === (url.match(/\)/g) ?? []).length;
    return balanced && !/[\s<>]/.test(url) ? url : `<${url.replace(/[<>]/g, encodeURIComponent)}>`;
}

function link(label: string, url: string): string {
    // A label that came out empty would leave `[](url)`, which renders as nothing at all.
    return `[${label || url}](${destination(url)})`;
}

function inlineToMarkdown(nodes: Inline[], options: MarkdownOptions): string {
    return (
        nodes
            .map((node) => {
                switch (node.kind) {
                    case "text":
                        return emphasise(escapeText(node.text), !!node.bold, !!node.italic);
                    case "code":
                        // A backtick inside the span means a longer fence, the same rule as a code block.
                        return `${"`".repeat(longestRun(node.text, "`") + 1)}${node.text}${"`".repeat(longestRun(node.text, "`") + 1)}`;
                    case "nowiki":
                        return escapeText(node.text);
                    case "break":
                        // Two spaces and a newline: markdown's hard break, and the only one that survives
                        // a round trip through the clipboard.
                        return "  \n";
                    case "external":
                        return link(escapeText(node.label), node.href);
                    case "file":
                        return fileToMarkdown(node.name, node.caption, options).inline;
                    case "link": {
                        const label = inlineToMarkdown(node.label, options);
                        const anchor = node.section ? `#${node.section.replace(/ /g, "_")}` : "";
                        const base = node.target ? options.pageUrl(node.target) : (options.selfUrl ?? "");
                        return base || anchor ? link(label, `${base}${anchor}`) : label;
                    }
                }
            })
            .join("")
            // Emphasis that ended mid-space leaves two of them behind — `'''bold ''' b`. Harmless in the
            // middle of a line and a hard break at the end of one, which the lookahead is there to spare.
            .replace(/ {2,}(?!\n)/g, " ")
    );
}

function longestRun(text: string, character: string): number {
    let longest = 0;
    let run = 0;
    for (const letter of text) {
        run = letter === character ? run + 1 : 0;
        longest = Math.max(longest, run);
    }
    return longest;
}

/**
 * `[[File:x.png|thumb|Caption]]` — an embed of the file container the mirror stored, or a link to the
 * wiki when it could not store one.
 *
 * The embed is the whole point of mirroring the bytes: an embedded file container is the same thing a
 * document gets when somebody drops a picture into it, so the wiki's diagram can be dragged out of
 * here and into a page, and the file plugin — not this one — decides how a PNG or a PDF is drawn.
 */
function fileToMarkdown(
    name: string,
    caption: Inline[],
    options: MarkdownOptions
): { inline: string; caption: string } {
    const containerId = options.fileEmbed?.(name);
    const text = inlineToMarkdown(caption, options);
    return {
        inline: containerId
            ? `!embed[${containerId}]{mode=embed}`
            : link(escapeText(name), options.fileUrl?.(name) ?? ""),
        caption: text
    };
}

function listToMarkdown(list: ListBlock, options: MarkdownOptions, indent: string): string[] {
    const lines: string[] = [];
    list.items.forEach((item, index) => {
        const marker = list.ordered ? `${index + 1}. ` : "- ";
        const content = inlineToMarkdown(item.content, options).replace(/\n/g, " ");
        lines.push(`${indent}${marker}${content}`.trimEnd());
        if (item.child) {
            // Indented by the width of this item's own marker, which is what makes the nested list a
            // child of it rather than a sibling that happens to be spaced in.
            lines.push(...listToMarkdown(item.child, options, `${indent}${" ".repeat(marker.length)}`));
        }
    });
    return lines;
}

/** A cell's text, on one line and with nothing in it that would end the cell early. */
function cellToMarkdown(cell: TableCell, options: MarkdownOptions): string {
    return inlineToMarkdown(cell.content, options)
        .replace(/\s*\n\s*/g, " ")
        .trim();
}

function alignmentRow(columns: number, aligns: (TableCell["align"] | undefined)[]): string {
    const cells = [];
    for (let column = 0; column < columns; column += 1) {
        switch (aligns[column]) {
            case "center":
                cells.push(":---:");
                break;
            case "right":
                cells.push("---:");
                break;
            case "left":
                cells.push(":---");
                break;
            default:
                cells.push("---");
        }
    }
    return `| ${cells.join(" | ")} |`;
}

function tableToMarkdown(block: Extract<Block, { kind: "table" }>, options: MarkdownOptions): string[] {
    // A spanned cell becomes itself plus the cells it was covering, so every row is the same width.
    const rows = block.rows.map((row) =>
        row.flatMap((cell) => [cell, ...Array.from({ length: (cell.colspan ?? 1) - 1 }, () => emptyCell(cell))])
    );
    if (rows.length === 0) {
        return [];
    }
    const columns = Math.max(...rows.map((row) => row.length));
    const aligns = Array.from(
        { length: columns },
        (_unused, column) => rows.find((row) => row[column]?.align)?.[column]?.align
    );

    // GFM has no table without a header row. A wiki table that opens with data gets an empty one
    // rather than having its first row promoted, which would print somebody's data as a heading.
    const headed = rows[0].some((cell) => cell.header);
    const body = headed ? rows.slice(1) : rows;
    const header = headed ? rows[0] : [];

    const lines = block.caption ? [`*${inlineToMarkdown(block.caption, options)}*`, ""] : [];
    lines.push(rowToMarkdown(header, columns, options), alignmentRow(columns, aligns));
    for (const row of body) {
        lines.push(rowToMarkdown(row, columns, options));
    }
    return lines;
}

function emptyCell(from: TableCell): TableCell {
    return { header: from.header, content: [] };
}

function rowToMarkdown(row: TableCell[], columns: number, options: MarkdownOptions): string {
    const cells = Array.from({ length: columns }, (_unused, column) =>
        row[column] ? cellToMarkdown(row[column], options) : ""
    );
    return `| ${cells.join(" | ")} |`;
}

function blockToMarkdown(block: Block, options: MarkdownOptions): string[] {
    switch (block.kind) {
        case "heading":
            // The level is kept as the wiki wrote it. `=` is reserved for the page title on a wiki, so
            // a page's own sections start at `==`, and shifting them would put the outline the
            // platform derives one level away from the outline the wiki shows.
            return [`${"#".repeat(Math.min(Math.max(block.level, 1), 6))} ${inlineToMarkdown(block.content, options)}`];
        case "paragraph":
            return paragraphToMarkdown(block.content, options);
        case "list":
            return listToMarkdown(block, options, "");
        case "definitions":
            return block.items.flatMap((item) => {
                const term = item.term ? `**${inlineToMarkdown(item.term, options)}**` : "";
                const [first, ...rest] = item.details.map((detail) => inlineToMarkdown(detail, options));
                const head = term && first ? `${term} — ${first}` : term || first || "";
                // A second detail under one term is a nested bullet: markdown has no `<dd>` to repeat.
                return [`- ${head}`, ...rest.map((detail) => `  - ${detail}`)];
            });
        case "pre": {
            const fence = "`".repeat(Math.max(3, longestRun(block.text, "`") + 1));
            return [fence, ...block.text.split("\n"), fence];
        }
        case "quote":
            return inlineToMarkdown(block.content, options)
                .split("\n")
                .map((line) => `> ${line}`.trimEnd());
        case "rule":
            return ["---"];
        case "table":
            return tableToMarkdown(block, options);
    }
}

/**
 * A paragraph, with a file embed lifted out of it onto a line of its own.
 *
 * `!embed[…]` is a **block** embed only when it is the whole line (`dialect.ts`), and a wiki writes
 * `[[File:x|thumb|caption]]` on a line by itself far more often than in the middle of a sentence. Left
 * inline it would render as a thumbnail wedged into a line of prose; lifted out it renders the way the
 * same picture does in a document, with its caption under it.
 */
function paragraphToMarkdown(content: Inline[], options: MarkdownOptions): string[] {
    const lines: string[] = [];
    let prose: Inline[] = [];

    const flush = (): void => {
        const text = inlineToMarkdown(prose, options).trim();
        prose = [];
        if (text) {
            lines.push(guardLineStart(text));
        }
    };

    for (const node of content) {
        if (node.kind === "file") {
            flush();
            const file = fileToMarkdown(node.name, node.caption, options);
            lines.push(file.inline, "");
            if (file.caption) {
                lines.push(`*${file.caption}*`, "");
            }
            continue;
        }
        prose.push(node);
    }
    flush();
    return lines;
}

/**
 * The page as markdown. Pure: the caller supplies the URLs and the file containers, because a
 * translation that went looking for either would be doing the mirror's job in the wrong place.
 */
export function toMarkdown(ast: WikiPageAst, options: MarkdownOptions): string {
    if (ast.redirectTo) {
        return `Redirect to ${link(escapeText(ast.redirectTo), options.pageUrl(ast.redirectTo))}`;
    }
    const chunks = ast.blocks.map((block) => blockToMarkdown(block, options).join("\n").trim()).filter(Boolean);
    return `${chunks.join("\n\n")}\n`.replace(/\n{3,}/g, "\n\n").replace(/^\n+/, "");
}
