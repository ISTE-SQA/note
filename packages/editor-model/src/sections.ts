import type { Block } from "./ast.js";
import { toAst } from "./ast.js";
import { inlinesToText } from "./text.js";

/**
 * The outline of a document, as the nested structure its headings declare (ADR 0011).
 *
 * This is the whole of what makes a section a container: the platform reconciles one row per node
 * here on every settle, so a heading typed in a browser becomes a thing with an id, a place in the
 * tree, an ACL and a backlink. Nothing about the source changes — a section names a *range* of the
 * markdown rather than holding bytes of its own — which is what keeps ADR 0001 intact.
 *
 * Pure and server-safe, like everything else in this package: the derivation runs with no browser.
 */

export interface DocumentSection {
    /** Heading depth, 1–6. Not the nesting depth: `###` under `#` is a child at level 3. */
    level: number;
    /** The heading's text, which is the section's name. Empty when the heading has no words. */
    title: string;
    /** Start of the heading line. */
    from: number;
    /** End of the section: just before the next heading at this level or above, or end of source. */
    to: number;
    children: DocumentSection[];
}

/**
 * The sections of a document, nested.
 *
 * ## The exception at the top
 *
 * A heading that is the **first content in the document** and the **only one at its level or above**
 * produces no section of its own; its children are returned as the top level instead. That heading is
 * the document's title — `deriveTitle` has always read it as one — and a page called "Report" whose
 * only child is a section called "Report", holding everything, is a level of tree that says nothing.
 *
 * Both halves of the test are needed. A document whose first line is `# One` and which later has
 * `# Two` has two real top-level sections, so the first one is not a title. A document that opens
 * with a paragraph and only then reaches `# Notes` is not titled by that heading either — the prose
 * above it would have nowhere to live.
 */
export function documentSections(source: string): DocumentSection[] {
    const headings = headingsIn(source);
    if (headings.length === 0) {
        return [];
    }

    const sections = nest(headings, source.length);
    const first = headings[0]!;
    const isTitle =
        // Nothing but whitespace before it, and no heading anywhere else can hold it.
        source.slice(0, first.from).trim().length === 0 &&
        !headings.slice(1).some((heading) => heading.level <= first.level);

    return isTitle ? sections[0]!.children : sections;
}

interface Heading {
    level: number;
    title: string;
    from: number;
}

function headingsIn(source: string): Heading[] {
    const found: Heading[] = [];
    // Only the top level of the AST is walked. A `#` inside a blockquote or a list item is a heading
    // to the parser and is not a section of the page: it belongs to the block that contains it, and
    // hoisting it out would make the outline disagree with what the reader sees.
    for (const block of toAst(source).blocks) {
        if (block.kind === "heading") {
            found.push({ level: block.level, title: inlinesToText(block.children).trim(), from: block.from });
        }
    }
    return found;
}

/**
 * Headings in source order into a tree, by level.
 *
 * A jump in depth — `#` straight to `###` — does not invent the level in between. The `###` becomes a
 * child of the `#`, because that is where the writer put it, and inserting an empty `##` to make the
 * levels contiguous would put a container in the tree that has no heading in the document.
 */
function nest(headings: Heading[], end: number): DocumentSection[] {
    const roots: DocumentSection[] = [];
    /** The chain from the outermost open section down to the last one, for finding a parent. */
    const open: DocumentSection[] = [];

    for (const [index, heading] of headings.entries()) {
        // A section runs until the next heading that is not inside it.
        const next = headings.slice(index + 1).find((candidate) => candidate.level <= heading.level);
        const section: DocumentSection = {
            level: heading.level,
            title: heading.title,
            from: heading.from,
            to: next ? next.from : end,
            children: []
        };

        while (open.length > 0 && open[open.length - 1]!.level >= heading.level) {
            open.pop();
        }
        (open[open.length - 1]?.children ?? roots).push(section);
        open.push(section);
    }
    return roots;
}

/** Every section in the tree, depth first — the order the reader meets them in. */
export function flattenSections(sections: readonly DocumentSection[]): DocumentSection[] {
    return sections.flatMap((section) => [section, ...flattenSections(section.children)]);
}
