import type { SyntaxNode } from "@lezer/common";
import { matchEmbed, parseMarkdown } from "./dialect.js";
import { readOptions, readWidth } from "./options.js";

/**
 * An embed in the source is the whole truth about a reference (ADR 0001): it moves with the text
 * under a CRDT splice, undoes as one operation, and copies by being copied. `container_reference` is
 * derived from it server-side by `findEmbeds`, so this file is on the integrity path — an embed the
 * parser sees but this misses is a backlink that never appears, and the reverse is a phantom edge.
 */

export type EmbedMode = "embed" | "link";

export interface EmbedRef {
    containerId: string;
    mode: EmbedMode;
    /**
     * How wide *this one* embed should be, as a percentage of the space it is offered (§7.1).
     *
     * Absent means "however wide this type of thing is normally", which is a question for the
     * container type and its host — a calendar event is the size of an appointment, a drawing takes
     * the width it is given up to a sensible maximum. Present means somebody dragged the handle on
     * this card in this document and meant it, and no default may override that.
     *
     * It belongs in the source rather than beside it for the reason every other property of an embed
     * does (ADR 0001): it moves with the text under a CRDT splice, undoes in one operation, copies by
     * being copied, and needs no second store to be kept in step with the document.
     */
    width?: number;
    /**
     * The MIME type **this one** embed leaves as, when the text it is in is sent somewhere outside
     * this product (§7.6, §5.2).
     *
     * Absent — and almost always absent — means the container type's own first choice that the far
     * end accepts, which is the answer for everything nobody has thought about: an event goes as an
     * appointment, a file goes as the file, a page goes as a picture. Present means somebody opened
     * the ⋯ menu on this card and chose, and no default may override that.
     *
     * It is here, in the source, for the reason {@link width} is (ADR 0001): it moves with the text
     * under a CRDT splice, undoes in one operation, copies by being copied, and needs no second store
     * to be kept in step with the draft. It also gets the lifetime right for free — a message is a
     * record of what was sent, and this only exists on text that has not been sent yet.
     */
    exportAs?: string;
}

/** `embed` (render the target) is the default; `link` (a reference badge) is the opt-in. */
const DEFAULT_MODE: EmbedMode = "embed";

/**
 * The `!embed[id]{mode=…}` source for a reference. Only options that were actually chosen are written, so
 * a later, better default can still apply to everything else.
 */
export function encodeEmbed(ref: EmbedRef): string {
    const options = [`mode=${ref.mode}`];
    // Written only when it was chosen. A document full of `width=100` would be a document in which
    // nothing can ever be given a better default again, and the same is true of `export=`: a draft
    // that names a format on every embed is a draft that can never be improved by a better default.
    if (ref.width !== undefined) {
        options.push(`width=${ref.width}`);
    }
    if (ref.exportAs !== undefined) {
        options.push(`export=${ref.exportAs}`);
    }
    return `!embed[${ref.containerId}]{${options.join(",")}}`;
}

function refFromOptions(containerId: string, options: string): EmbedRef {
    const values = readOptions(options);
    const mode = values.get("mode");
    const width = readWidth(values);
    const exportAs = readMimeType(values.get("export"));
    // Unknown options are dropped rather than kept: `edit=on` was written by a build that let an
    // embed be read-only, which is not a thing an embedded container is any more — what is embedded
    // in a page is part of the page, and part of a page you can edit is editable.
    return {
        containerId,
        mode: mode === "embed" || mode === "link" ? mode : DEFAULT_MODE,
        ...(width === undefined ? {} : { width }),
        ...(exportAs === undefined ? {} : { exportAs })
    };
}

/**
 * A MIME type from an option value, or undefined.
 *
 * Shape only, and no list: what a container type can produce is that type's business and this module
 * is in the parser. Rejecting the shape still matters — an option list is a comma-separated string,
 * so anything with a comma in it was never one value, and `export=` with nothing after it is a key
 * somebody half-typed rather than a request for a format called "".
 */
function readMimeType(value: string | undefined): string | undefined {
    return value && /^[a-z]+\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i.test(value) ? value.toLowerCase() : undefined;
}

/** Decodes exactly one embed. Trailing content makes it a paste of prose, not an embed, so: null. */
export function decodeEmbed(text: string): EmbedRef | null {
    const trimmed = text.trim();
    const match = matchEmbed(trimmed, 0);
    if (!match || match.to !== trimmed.length) {
        return null;
    }
    return refFromOptions(
        trimmed.slice(match.targetFrom, match.targetTo),
        trimmed.slice(match.optionsFrom, match.optionsTo)
    );
}

/** Reads a ref off an `Embed` syntax node. Returns null for any other node. */
export function embedRefFromNode(node: SyntaxNode, source: string): EmbedRef | null {
    if (node.name !== "Embed") {
        return null;
    }
    let containerId: string | null = null;
    let options = "";
    for (let child = node.firstChild; child; child = child.nextSibling) {
        if (child.name === "EmbedTarget") {
            containerId = source.slice(child.from, child.to);
        } else if (child.name === "EmbedOptions") {
            options = source.slice(child.from, child.to);
        }
    }
    return containerId === null ? null : refFromOptions(containerId, options);
}

export interface FoundEmbed {
    ref: EmbedRef;
    from: number;
    to: number;
}

/**
 * Every embed in a document, in source order. This parses rather than scanning with a regex because
 * the answer has to agree with what the editor renders: an `!embed[…]` inside a fenced block or a
 * code span is text about embeds, and mirroring it into `container_reference` would invent an edge
 * the user never made.
 */
export function findEmbeds(source: string): FoundEmbed[] {
    const found: FoundEmbed[] = [];
    const cursor = parseMarkdown(source).cursor();
    do {
        if (cursor.name === "Embed") {
            const ref = embedRefFromNode(cursor.node, source);
            if (ref) {
                found.push({ ref, from: cursor.from, to: cursor.to });
            }
        }
    } while (cursor.next());
    return found;
}
