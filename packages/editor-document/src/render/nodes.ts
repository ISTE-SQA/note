import { askForImagePreview, type PreviewImage } from "../preview.js";
import type { EmbedRenderer } from "../editor/widgets.js";
import CodeBlock from "./CodeBlock.vue";
import EmbedHost from "./EmbedHost.vue";
import { containerIdOfLink } from "../container-link.js";
import { drawTimestamp } from "../timestamp.js";
import { toAst, type Block, type Inline } from "@note/editor-model";
import { Fragment, h, type VNode } from "vue";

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
     * Who an `@handle` in the text is. Absent, a handle is the text it was typed as — which is right
     * for a page, where `@` means nothing, and wrong in a chat, where it is a person.
     */
    mention?: MentionRenderer;
    /**
     * A picture for a `:shortcode:` the dialect's table does not know — a chat server's custom emoji
     * (`partyparrot` → its image URL). Asked only about text between two colons that the parser left
     * as text, so a standard emoji, code and URLs never reach it; undefined keeps the words.
     */
    customEmoji?: (name: string) => string | undefined;
}

/**
 * The host's people, for drawing `@anna` as **Anna Berg** — a chat's mentions (`mention-complete.ts`
 * writes the handle, because the handle is what the chat server reads).
 */
export interface MentionRenderer {
    /** The name to draw for this handle, or undefined for a handle this host does not know. */
    name(username: string): string | undefined;
    /** A click on the name, with the element it landed on for a card to be put beside. */
    open?(username: string, anchor: HTMLElement): void;
}

/**
 * An `@handle` where a mention can start — the same boundary the completion opens on, so an address
 * (`me@example.com`) is never a person. The handle ends on a letter, digit or `_`: the full stop after
 * "thanks @anna." is the sentence's.
 */
const MENTION = /(^|[\s([{"'*_~])@([\p{L}\p{N}._-]*[\p{L}\p{N}_])/gu;

/** Addressing a room rather than a person: drawn as a pill, with nobody to open. */
const EVERYBODY = new Set(["all", "here"]);

/** `:name:` as a chat server writes a custom emoji: no spaces and no colon inside. */
const SHORTCODE = /:([^\s:]{1,64}):/g;

/**
 * Text, with any custom emoji in it drawn as its picture and the rest handed on for mentions.
 *
 * An image at the height of the line around it (`style.css`), with the shortcode as its alternative
 * text so that copying the message, a screen reader and a picture that fails to load all say what was
 * written.
 */
function renderText(value: string, options: RenderContext, key: number): VNode | string {
    const custom = options.customEmoji;
    if (!custom || !value.includes(":")) {
        return renderMentions(value, options, key);
    }
    const out: (VNode | string)[] = [];
    let last = 0;
    for (const match of value.matchAll(SHORTCODE)) {
        const name = match[1]!;
        const src = custom(name);
        if (!src) {
            continue;
        }
        if (match.index > last) {
            out.push(renderMentions(value.slice(last, match.index), options, out.length));
        }
        out.push(
            h("img", {
                key: out.length,
                src,
                alt: `:${name}:`,
                class: "note-custom-emoji",
                "data-tip": `:${name}:`,
                draggable: "false",
                decoding: "async"
            })
        );
        last = match.index + match[0].length;
    }
    if (out.length === 0) {
        return renderMentions(value, options, key);
    }
    if (last < value.length) {
        out.push(renderMentions(value.slice(last), options, out.length));
    }
    return h(Fragment, { key }, out);
}

function renderMentions(value: string, options: RenderContext, key: number): VNode | string {
    const mention = options.mention;
    if (!mention || !value.includes("@")) {
        return value;
    }
    const out: (VNode | string)[] = [];
    let last = 0;
    for (const match of value.matchAll(MENTION)) {
        const username = match[2]!;
        const everybody = EVERYBODY.has(username);
        const name = everybody ? undefined : mention.name(username);
        if (!everybody && name === undefined) {
            continue;
        }
        const start = match.index + match[1]!.length;
        out.push(value.slice(last, start));
        last = start + 1 + username.length;
        const open = mention.open;
        out.push(
            everybody || !open
                ? h("span", { key: out.length, class: "note-mention", "data-username": username }, `@${username}`)
                : h(
                      "button",
                      {
                          key: out.length,
                          type: "button",
                          class: "note-mention",
                          "data-username": username,
                          "data-tip": `@${username}`,
                          onClick: (event: MouseEvent) => {
                              event.preventDefault();
                              open(username, event.currentTarget as HTMLElement);
                          }
                      },
                      name || `@${username}`
                  )
        );
    }
    if (out.length === 0) {
        return value;
    }
    out.push(value.slice(last));
    return h(Fragment, { key }, out);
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
 * A link to a container is that container (`../container-link.ts`), and what it is drawn *as* depends
 * on where it stands.
 *
 * **A link alone in a paragraph is an embed; a link in a sentence is a reference.** That is the same
 * distinction `isBlockLevelEmbed` draws for the real syntax, and the same one a person means: a line
 * that is only a pointer is *about* the thing, and a word in a sentence points at it.
 *
 * The **editor** draws every container link as a reference, block position included — see
 * `editor/live-preview.ts`, which says why.
 */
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

/** A document's blocks as vnodes, for read-only rendering outside the editor. */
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
            if (block.children.some(isCardEmbed)) {
                return h(Fragment, { key }, splitAtCards(block.children, options));
            }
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
 * Markdown source → nodes: parse, then {@link renderBlocks}.
 *
 * The pair exists because a caller usually has the source rather than an AST, and because a *document*
 * is the only thing this renders — a markdown table is not one of those (ADR 0001). Pipe syntax is an
 * import format: the document plugin turns it into a real table container the moment somebody opens
 * the page, and the chat does the same when an answer lands (`state/message-tables.ts`), so nothing
 * here has to know what a `|` means.
 */
export function renderMarkdown(source: string, options: RenderOptions = {}): VNode[] {
    return renderBlocks(toAst(source).blocks, options);
}

/** An embed drawn as a card rather than a chip — which is a block, wherever in a line it was written. */
function isCardEmbed(inline: Inline): inline is Extract<Inline, { kind: "embed" }> {
    return inline.kind === "embed" && inline.ref.mode !== "link";
}

/**
 * A paragraph with a card in it, drawn as the paragraphs either side of the card and the card between.
 *
 * Markdown joins lines with no blank between them into one paragraph, so `Hi\n!embed[…]\nthanks` —
 * which is what a chat reply under a quote is — is one `<p>` holding text, a break, the embed, a break,
 * text. The card is a block, and a `<br>` straight after a block starts a line of its own with nothing
 * on it: the reply sat a whole empty line below the quote. The editor draws the same source as a card
 * on its own line (`embedFillsItsLine`), so the breaks that only put the card on its own line are
 * dropped here, and what is left of the text either side is a paragraph like any other.
 */
function splitAtCards(inlines: Inline[], options: RenderContext): VNode[] {
    const out: VNode[] = [];
    let run: Inline[] = [];
    const flush = (): void => {
        let from = 0;
        let to = run.length;
        const blank = (inline: Inline | undefined) =>
            inline?.kind === "break" || (inline?.kind === "text" && inline.value.trim().length === 0);
        while (from < to && blank(run[from])) {
            from += 1;
        }
        while (to > from && blank(run[to - 1])) {
            to -= 1;
        }
        if (to > from) {
            out.push(h("p", { key: out.length }, renderInlines(run.slice(from, to), options)));
        }
        run = [];
    };
    for (const inline of inlines) {
        if (isCardEmbed(inline)) {
            flush();
            out.push(renderInline(inline, options, out.length) as VNode);
        } else {
            run.push(inline);
        }
    }
    flush();
    return out;
}

/** A run of inlines, keyed by position. */
function renderInlines(inlines: Inline[], options: RenderContext): (VNode | string)[] {
    return inlines.map((inline, key) => renderInline(inline, options, key));
}

/** One inline node as a vnode, or as a string for text. */
function renderInline(inline: Inline, options: RenderContext, key: number): VNode | string {
    switch (inline.kind) {
        case "text":
            return renderText(inline.value, options, key);
        case "strong":
            return h("strong", { key }, renderInlines(inline.children, options));
        case "emphasis":
            return h("em", { key }, renderInlines(inline.children, options));
        case "strike":
            return h("s", { key }, renderInlines(inline.children, options));
        case "code":
            return h("code", { key }, inline.value);
        case "link":
            return renderLink(inline, options, key);
        case "image":
            return renderImage(inline, options, key);
        case "embed":
            return h(EmbedHost, {
                key,
                containerId: inline.ref.containerId,
                mode: inline.ref.mode,
                render: options.embed,
                width: inline.ref.width,
                label: options.embedLabel?.(inline.ref.containerId)
            });
        case "emoji":
            return h(
                "span",
                { key, class: "note-emoji", role: "img", "aria-label": inline.name, "data-tip": `:${inline.name}:` },
                inline.char
            );
        case "timestamp":
            return renderTimestamp(inline, key);
        case "break":
            return h("br", { key });
    }
}

/** A link: a container reference as its badge, anything else as an anchor that cannot reach back. */
function renderLink(inline: Extract<Inline, { kind: "link" }>, options: RenderContext, key: number): VNode {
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
        // No mention inside a link: a button in an anchor is two clicks in one place.
        renderInlines(inline.children, { ...options, mention: undefined })
    );
}

/** A picture, entered into the gallery the shell's viewer pages through. */
function renderImage(inline: Extract<Inline, { kind: "image" }>, options: RenderContext, key: number): VNode {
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

/** A timestamp, drawn (and kept current) by the editor's own function. */
function renderTimestamp(inline: Extract<Inline, { kind: "timestamp" }>, key: number): VNode {
    const { time, format } = inline;
    // Drawn by the same function as the editor's widget, through a ref, because a relative
    // one rewrites its own words as time passes and that is not a re-render of the message.
    return h("time", {
        key: `${key}:${time}:${format}`,
        ref: (element) => {
            if (element instanceof HTMLElement) {
                drawTimestamp(element, time, format);
            }
        }
    });
}
