import type { ContainerContext } from "@note/plugin-api";

/**
 * The PDF reader mounted for one container context, so that the container type can search it
 * (ADR 0059).
 *
 * `search` and `reveal` are members of the **container type**, and the thing that holds the
 * document — its text, its pages, its highlight — is the **component**. The seam between them is this
 * map, keyed on the `ContainerContext` itself: the shell builds exactly one per mounted instance and
 * hands the same object to `FileView` as a prop and to the type's methods as an argument. Same shape,
 * and the same reasoning, as the document plugin's `lib/editors.ts`.
 *
 * A `WeakMap`, so a reader torn down without its release running is collected with its context.
 */

/** One occurrence, as the reader counts them: which page, and which match on that page. */
export interface PdfMatch {
    page: number;
    local: number;
    /** Already escaped and marked — see `@note/ui/lib/snippet`. */
    snippet: string;
}

export interface PdfFinder {
    /**
     * Every occurrence in the document, in reading order.
     *
     * Extracts the text first if nobody has yet: pdf.js runs on this thread, so a long document is a
     * stutter, and it is one nobody asked for if they only wanted to read it.
     */
    find(query: string, signal: AbortSignal): Promise<PdfMatch[]>;
    /** Puts the highlight on one match and brings its page into view. `false` if it has gone. */
    reveal(page: number, local: number): boolean;
    /**
     * Whether the document has any text at all — `false` for a scan.
     *
     * `undefined` until the text has been read, because "not yet known" and "there is none" lead to
     * opposite sentences and only one of them is worth saying to a reader.
     */
    hasText(): boolean | undefined;
}

const readers = new WeakMap<ContainerContext, PdfFinder>();

export function registerReader(ctx: ContainerContext, finder: PdfFinder): () => void {
    readers.set(ctx, finder);
    return () => {
        if (readers.get(ctx) === finder) {
            readers.delete(ctx);
        }
    };
}

/**
 * The reader for this view, or nothing.
 *
 * Nothing is the normal answer for a file that is not a PDF — an image, a spreadsheet — and for a
 * preview rendering, which draws page one and has no scroller to reveal anything in.
 */
export function readerFor(ctx: ContainerContext): PdfFinder | undefined {
    return readers.get(ctx);
}
