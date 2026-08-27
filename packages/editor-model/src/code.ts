import { toAst } from "./ast.js";

/**
 * The fenced code blocks of a document, as the things the platform gives an identity to (ADR 0084).
 *
 * This is to a code block what {@link documentSections} is to a heading: the platform reconciles one
 * container row per entry here on every settle, so a fence typed in a browser becomes a thing with an
 * id, a place in the tree, an ACL and a backlink — and therefore something that can be embedded on
 * another page. Nothing about the source changes; a block names a **range** of the markdown rather
 * than holding bytes of its own, which is what keeps ADR 0001 intact.
 *
 * Pure and server-safe, like everything else in this package.
 */

export interface DocumentCodeBlock {
    /**
     * What the writer called it: everything on the fence after the language.
     *
     * ```` ```ts deploy script ```` is a block named "deploy script". Empty when the fence says only a
     * language, or nothing at all, which is most of them — and that is why identity does not rest on
     * it alone (see below).
     */
    name: string;
    /** The first word of the info string: `ts`, `python`, `sql`. Empty for a bare fence. */
    language: string;
    /** Start of the opening fence. */
    from: number;
    /** End of the closing fence. */
    to: number;
    /** What is between the fences — the block's text, with no fence and nothing escaped. */
    code: string;
}

/**
 * Every fenced code block in the document, in source order.
 *
 * Only the top level of the AST is walked, for the same reason `headingsIn` walks only the top level:
 * a fence inside a blockquote or a list item belongs to the block that contains it, and hoisting it
 * into the outline would make the tree disagree with what the reader sees.
 */
export function documentCodeBlocks(source: string): DocumentCodeBlock[] {
    const found: DocumentCodeBlock[] = [];
    for (const block of toAst(source).blocks) {
        if (block.kind !== "code") {
            continue;
        }
        // `language` off the AST is the whole info string; the fence's first word is the language and
        // the rest is a name. Split on the first run of whitespace, so "deploy script" stays one name.
        const info = (block.language ?? "").trim();
        const gap = info.search(/\s/);
        found.push({
            language: gap === -1 ? info : info.slice(0, gap),
            name: gap === -1 ? "" : info.slice(gap + 1).trim(),
            from: block.from,
            to: block.to,
            code: block.value
        });
    }
    return found;
}

/**
 * What to call one in a tree.
 *
 * The name if the writer gave one, the language if not, and "Code" for a bare fence — in that order,
 * because it is the order of how much the writer said. A sidebar full of rows called "ts" is the
 * honest rendering of a document full of unnamed TypeScript blocks, and the cure is to name them on
 * the fence, which is one word in the document rather than a field somewhere else.
 */
export function codeBlockTitle(block: Pick<DocumentCodeBlock, "name" | "language">): string {
    return block.name || block.language || "Code";
}
