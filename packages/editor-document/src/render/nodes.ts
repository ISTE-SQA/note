import { askForImagePreview, type PreviewImage } from "../preview.js";
import type { EmbedRenderer } from "../editor/widgets.js";
import CodeBlock from "./CodeBlock.vue";
import EmbedHost from "./EmbedHost.vue";
import {
    findMarkdownTables,
    toAst,
    type Block,
    type ColumnAlign,
    type Inline,
    type MarkdownTable
} from "@note/editor-model";
import { h, type VNode } from "vue";

/**
 * Markdown AST → Vue nodes, for everywhere a document is shown but not edited: `embed` mode, the
 * exportable projection the render service turns into a PDF (§D13), and the agent's chat output.
 *
 * It renders from the same AST the editor decorates and the same one `astToHtml` walks, so the three
 * cannot drift into showing different documents. What it deliberately does *not* do is sanitise —
 * `@note/editor-model` rejects dangerous URLs when it builds the AST, which is the single place that
 * rule can live without one of these renderers forgetting it.
 */

export interface RenderOptions {
    /** Mounts an embedded container. Absent outside the shell; embeds then show a placeholder. */
    embed?: EmbedRenderer;
    /**
     * What to call an embed that will not be mounted — the render service's PDF, mainly.
     *
     * Synchronous, and therefore the caller's problem to have resolved beforehand: the render service
     * screenshots the first settled paint, so a title that arrived a tick later would be a title that
     * was not in the file. Returning undefined is fine and means "call it a container".
     */
    embedLabel?: (containerId: string) => string | undefined;
    /**
     * Draw a GFM pipe table as a table (`@note/editor-model`'s `tables.ts`).
     *
     * **Off by default, and it belongs off in a document.** A table there is a container (ADR 0001),
     * and `| a | b |` is an import format that the document plugin converts into one the moment
     * somebody with a keyboard opens the page — drawing it as a grid in the meantime would be the
     * product showing two different things called a table and converting one into the other behind
     * the reader's back.
     *
     * It is on where the markdown comes from an author who **cannot** make a container: the agent's
     * answers (§8.1), which a model writes and the platform stores as text. There is nothing to
     * convert them into and nobody to do the converting, so the choice there is between a table and a
     * paragraph of pipes.
     */
    tables?: boolean;
}

/**
 * The options, plus the pictures found so far.
 *
 * Every image in one `renderBlocks` call is a gallery, in document order, so that clicking the third
 * screenshot in a mail opens at the third and the arrow keys reach the other seven. The array is made
 * once per top-level call and carried down through the recursion — a fresh one per nested call would
 * make every list item its own gallery of one.
 */
interface RenderContext extends RenderOptions {
    gallery?: PreviewImage[];
}

/**
 * A link **to a container in this instance** — `https://…/c/019ff…` — is that container, not a URL.
 *
 * It exists because of the round trip. An embed is `!embed[id]{mode}` in the source, and that syntax
 * cannot leave the building: a message sent to RocketChat or to somebody's Outlook carries a *link*
 * beside the exported file (ADR 0025), because a link is the one form every other system understands.
 * So the copy that comes back through the mirror has a URL where the embed was, and a product that
 * renders it as a URL has forgotten what it sent — a calendar invitation arrives as a blue `/c/019ff…`
 * under an attachment, when the reader is looking at their own event.
 *
 * **A link alone in a paragraph is an embed; a link in a sentence is a reference.** That is the same
 * distinction `isBlockLevelEmbed` draws for the real syntax, and the same one a person means: a line
 * that is only a pointer is *about* the thing, and a word in a sentence points at it.
 *
 * Only this origin, and only what looks like a container id. Somebody else's `/c/` is somebody else's
 * page.
 */
const containerLink = /^\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export function containerIdOfLink(href: string): string | undefined {
    if (typeof window === "undefined") {
        return undefined;
    }
    try {
        const url = new URL(href, window.location.origin);
        if (url.origin !== window.location.origin) {
            return undefined;
        }
        return containerLink.exec(url.pathname)?.[1];
    } catch {
        return undefined;
    }
}

/** A paragraph whose whole content is one link to a container: the block form. */
function loneContainerLink(block: Block): { containerId: string; href: string; label: string } | undefined {
    if (block.kind !== "paragraph") {
        return undefined;
    }
    const meaningful = block.children.filter((child) => child.kind !== "text" || child.value.trim().length > 0);
    const [only] = meaningful;
    if (meaningful.length !== 1 || only?.kind !== "link") {
        return undefined;
    }
    const containerId = containerIdOfLink(only.href);
    return containerId ? { containerId, href: only.href, label: linkText(only.children) || only.href } : undefined;
}

/** A link's own words, for the day the container it names is no longer there. */
function linkText(children: Inline[]): string {
    return children
        .map((child) => {
            if (child.kind === "text" || child.kind === "code") {
                return child.value;
            }
            return "children" in child ? linkText(child.children) : "";
        })
        .join("")
        .trim();
}

export function renderBlocks(blocks: Block[], options: RenderOptions = {}): VNode[] {
    const context: RenderContext = { ...options, gallery: (options as RenderContext).gallery ?? [] };
    return blocks.map((block, index) => renderBlock(block, context, index));
}

function renderBlock(block: Block, options: RenderContext, key: number): VNode {
    const linked = loneContainerLink(block);
    if (linked) {
        return h(EmbedHost, {
            key,
            containerId: linked.containerId,
            mode: "embed",
            render: options.embed,
            // What this was before it was an embed. A link to something that has since been deleted
            // goes back to being a link, rather than a card announcing that the reader may not look.
            fallbackHref: linked.href,
            label: linked.label
        });
    }
    switch (block.kind) {
        case "paragraph":
            return h("p", { key }, renderInlines(block.children, options));
        case "heading":
            return h(`h${block.level}`, { key }, renderInlines(block.children, options));
        case "blockquote":
            return h("blockquote", { key }, renderBlocks(block.children, options));
        case "list":
            return h(
                block.ordered ? "ol" : "ul",
                {
                    key,
                    start: block.start,
                    class: block.items.some((item) => item.checked !== undefined) ? "note-tasks" : undefined
                },
                block.items.map((item, itemKey) =>
                    item.checked === undefined
                        ? h("li", { key: itemKey }, renderBlocks(item.children, options))
                        : // The body is wrapped, and it has to be. An item's content is *blocks* — a
                          // paragraph, possibly a nested list under it — so a bare checkbox followed
                          // by a `<p>` puts the text on the line below the box it belongs to. The
                          // wrapper makes the row two things instead of one plus however many blocks
                          // the item happens to have, which is what lets the checkbox sit beside the
                          // whole of its content rather than above it.
                          h("li", { key: itemKey, class: "note-task" }, [
                              h("input", { type: "checkbox", checked: item.checked, disabled: true }),
                              h("div", { class: "note-task-body" }, renderBlocks(item.children, options))
                          ])
                )
            );
        case "code":
            return h(CodeBlock, { key, code: block.value, language: block.language });
        case "embed":
            return h(EmbedHost, {
                key,
                containerId: block.ref.containerId,
                mode: block.ref.mode,
                render: options.embed,
                width: block.ref.width,
                label: options.embedLabel?.(block.ref.containerId)
            });
        case "thematicBreak":
            return h("hr", { key });
    }
}

/**
 * Markdown source → nodes, which is {@link renderBlocks} plus the one thing that cannot be done from
 * the AST: the pipe table, which this dialect deliberately does not parse.
 *
 * The source is cut into the spans that are tables and the spans that are not, and the second kind is
 * parsed and rendered exactly as before. So a table costs nothing anywhere it does not appear, and an
 * answer that is prose, a table, and more prose is three renders rather than one — which is also why
 * the split happens here rather than inside `toAst`: the AST stays the document model, and this stays
 * a rendering concession to markdown somebody else wrote.
 */
export function renderMarkdown(source: string, options: RenderOptions = {}): VNode[] {
    const tables = options.tables ? findMarkdownTables(source) : [];
    if (tables.length === 0) {
        return renderBlocks(toAst(source).blocks, options);
    }

    const context: RenderContext = { ...options, gallery: (options as RenderContext).gallery ?? [] };
    const nodes: VNode[] = [];
    let at = 0;
    for (const table of tables) {
        const before = source.slice(at, table.from);
        if (before.trim() !== "") {
            nodes.push(...renderBlocks(toAst(before).blocks, context));
        }
        nodes.push(renderTable(table, context, nodes.length));
        at = table.to;
    }
    const after = source.slice(at);
    if (after.trim() !== "") {
        nodes.push(...renderBlocks(toAst(after).blocks, context));
    }
    return nodes;
}

/**
 * A found table, drawn.
 *
 * It scrolls inside its own box for the same reason a table container does (`style.css`): a reply
 * with six columns in a pane half the width of the window must not push the conversation sideways.
 */
function renderTable(table: MarkdownTable, options: RenderContext, key: number): VNode {
    const cell = (tag: "th" | "td", text: string, column: number, cellKey: number): VNode =>
        h(tag, { key: cellKey, class: alignClass(table.align[column] ?? null) }, renderCell(text, options));

    return h("div", { key, class: "note-markdown-table" }, [
        h("table", [
            h("thead", [
                h(
                    "tr",
                    table.header.map((text, column) => cell("th", text, column, column))
                )
            ]),
            h(
                "tbody",
                table.rows.map((row, rowKey) =>
                    h(
                        "tr",
                        { key: rowKey },
                        row.map((text, column) => cell("td", text, column, column))
                    )
                )
            )
        ])
    ]);
}

function alignClass(align: ColumnAlign): string | undefined {
    return align === null ? undefined : `note-align-${align}`;
}

/**
 * What is inside one cell: markdown, rendered inline.
 *
 * A cell is almost always a phrase, and a phrase is one paragraph — whose `<p>` would put a margin
 * inside a table cell. So the paragraph is unwrapped where there is exactly one, and anything more
 * ambitious (two paragraphs, a list, an embed on its own line) falls back to blocks and keeps its
 * structure.
 */
function renderCell(text: string, options: RenderContext): (VNode | string)[] {
    const blocks = toAst(text).blocks;
    const only = blocks.length === 1 ? blocks[0] : undefined;
    if (only?.kind === "paragraph") {
        return renderInlines(only.children, options);
    }
    return renderBlocks(blocks, options);
}

function renderInlines(inlines: Inline[], options: RenderContext): (VNode | string)[] {
    return inlines.map((inline, key) => renderInline(inline, options, key));
}

function renderInline(inline: Inline, options: RenderContext, key: number): VNode | string {
    switch (inline.kind) {
        case "text":
            return inline.value;
        case "strong":
            return h("strong", { key }, renderInlines(inline.children, options));
        case "emphasis":
            return h("em", { key }, renderInlines(inline.children, options));
        case "strike":
            return h("s", { key }, renderInlines(inline.children, options));
        case "code":
            return h("code", { key }, inline.value);
        case "link": {
            // A link to a container here is a reference to it — a badge with its icon and title,
            // which is what the reader wants and what the same link renders as everywhere else.
            const referenced = containerIdOfLink(inline.href);
            if (referenced) {
                return h(EmbedHost, {
                    key,
                    containerId: referenced,
                    mode: "link",
                    render: options.embed,
                    fallbackHref: inline.href,
                    label: linkText(inline.children) || inline.href
                });
            }
            // `rel` is not optional: a document can contain anyone's link, including one pasted from
            // a mail we mirrored, and `noopener` is what stops the target reaching back into the tab.
            //
            // A markdown title — `[text](url "the title")` — is drawn by the shell like every other
            // label in the product rather than by the browser (ADR 0018). It stays a `title` in the
            // *markup* `astToHtml` writes, which is the interchange format and is read back as one.
            return h(
                "a",
                {
                    key,
                    href: inline.href,
                    "data-tip": inline.title,
                    target: "_blank",
                    rel: "noopener noreferrer"
                },
                renderInlines(inline.children, options)
            );
        }
        case "image": {
            // Clicking it opens the shell's viewer, wherever this is being rendered — see
            // `preview.ts`. The cursor says so; without that the picture looks like an illustration
            // and the gesture is one nobody tries.
            const gallery = options.gallery ?? [];
            const index = gallery.length;
            gallery.push({ src: inline.src, alt: inline.alt, caption: inline.title ?? inline.alt });
            return h("img", {
                key,
                src: inline.src,
                alt: inline.alt,
                "data-tip": inline.title,
                class: "note-image",
                // A width chosen for this one picture, in the document that holds it (`options.ts`).
                style: inline.width === undefined ? undefined : { inlineSize: `${inline.width}%` },
                onClick: (event: MouseEvent) => {
                    const target = event.currentTarget;
                    if (target) {
                        askForImagePreview(target, gallery, index);
                    }
                }
            });
        }
        case "embed":
            return h(EmbedHost, {
                key,
                containerId: inline.ref.containerId,
                mode: inline.ref.mode,
                render: options.embed,
                width: inline.ref.width,
                label: options.embedLabel?.(inline.ref.containerId)
            });
        case "break":
            return h("br", { key });
    }
}
