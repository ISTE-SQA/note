import type { Block, DocumentAst, Inline, ListItem } from "./ast.js";
import type { EmbedRef } from "./embeds.js";
import { escapeHtmlAttribute, escapeHtmlText } from "./entities.js";
import { renderBlocks } from "./html-markdown.js";
import { parseHtml, type HtmlNode } from "./html-parse.js";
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
