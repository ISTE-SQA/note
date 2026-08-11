import type { EmbedRenderer } from "../editor/widgets.js";
import EmbedHost from "./EmbedHost.vue";
import type { Block, Inline } from "@note/editor-model";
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
    /** Mounts an embedded container. Absent outside the shell; embeds then show their reference. */
    embed?: EmbedRenderer;
}

export function renderBlocks(blocks: Block[], options: RenderOptions = {}): VNode[] {
    return blocks.map((block, index) => renderBlock(block, options, index));
}

function renderBlock(block: Block, options: RenderOptions, key: number): VNode {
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
                    h("li", { key: itemKey, class: item.checked === undefined ? undefined : "note-task" }, [
                        ...(item.checked === undefined
                            ? []
                            : [h("input", { type: "checkbox", checked: item.checked, disabled: true })]),
                        ...renderBlocks(item.children, options)
                    ])
                )
            );
        case "code":
            return h("pre", { key }, [
                h("code", { class: block.language ? `language-${block.language}` : undefined }, block.value)
            ]);
        case "table":
            return h("table", { key }, [
                h("thead", [
                    h(
                        "tr",
                        block.header.map((cell, cellKey) =>
                            h(
                                "th",
                                { key: cellKey, style: alignment(block.align[cellKey]) },
                                renderInlines(cell, options)
                            )
                        )
                    )
                ]),
                h(
                    "tbody",
                    block.rows.map((row, rowKey) =>
                        h(
                            "tr",
                            { key: rowKey },
                            row.map((cell, cellKey) =>
                                h(
                                    "td",
                                    { key: cellKey, style: alignment(block.align[cellKey]) },
                                    renderInlines(cell, options)
                                )
                            )
                        )
                    )
                )
            ]);
        case "embed":
            return h(EmbedHost, { key, containerId: block.ref.containerId, render: options.embed });
        case "thematicBreak":
            return h("hr", { key });
    }
}

function renderInlines(inlines: Inline[], options: RenderOptions): (VNode | string)[] {
    return inlines.map((inline, key) => renderInline(inline, options, key));
}

function renderInline(inline: Inline, options: RenderOptions, key: number): VNode | string {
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
        case "link":
            // `rel` is not optional: a document can contain anyone's link, including one pasted from
            // a mail we mirrored, and `noopener` is what stops the target reaching back into the tab.
            return h(
                "a",
                { key, href: inline.href, title: inline.title, target: "_blank", rel: "noopener noreferrer" },
                renderInlines(inline.children, options)
            );
        case "image":
            return h("img", { key, src: inline.src, alt: inline.alt, title: inline.title });
        case "embed":
            return h(EmbedHost, { key, containerId: inline.ref.containerId, render: options.embed });
        case "break":
            return h("br", { key });
    }
}

function alignment(align: "left" | "center" | "right" | null | undefined): Record<string, string> | undefined {
    return align ? { textAlign: align } : undefined;
}
