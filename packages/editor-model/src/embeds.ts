import type { SyntaxNode } from "@lezer/common";
import { matchEmbed, parseMarkdown } from "./dialect.js";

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
}

/** `embed` (render the target) is the default; `link` (a reference badge) is the opt-in. */
const DEFAULT_MODE: EmbedMode = "embed";

export function encodeEmbed(ref: EmbedRef): string {
    return `!embed[${ref.containerId}]{mode=${ref.mode}}`;
}

/** Options are `key=value` pairs; unknown keys are ignored so older clients survive new ones. */
function readOptions(options: string): Map<string, string> {
    const values = new Map<string, string>();
    for (const part of options.split(",")) {
        const eq = part.indexOf("=");
        if (eq >= 0) {
            values.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
        }
    }
    return values;
}

function refFromOptions(containerId: string, options: string): EmbedRef {
    const values = readOptions(options);
    const mode = values.get("mode");
    // Unknown options are dropped rather than kept: `edit=on` was written by a build that let an
    // embed be read-only, which is not a thing an embedded container is any more — what is embedded
    // in a page is part of the page, and part of a page you can edit is editable.
    return {
        containerId,
        mode: mode === "embed" || mode === "link" ? mode : DEFAULT_MODE
    };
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
