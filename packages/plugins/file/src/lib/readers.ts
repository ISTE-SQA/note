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

/** Whoever asked for a reader this context does not have yet — see {@link whenReader}. */
const waiting = new WeakMap<ContainerContext, Set<(finder: PdfFinder) => void>>();

/**
 * Makes a view's PDF reader findable from its context, and hands it to anybody already waiting for
 * it; the returned function forgets it again.
 */
export function registerReader(ctx: ContainerContext, finder: PdfFinder): () => void {
    readers.set(ctx, finder);
    const callers = waiting.get(ctx);
    if (callers) {
        waiting.delete(ctx);
        for (const resolve of callers) {
            resolve(finder);
        }
    }
    return () => {
        if (readers.get(ctx) === finder) {
            readers.delete(ctx);
        }
    };
}

/** How long a search will wait for a PDF's reader before answering with nothing. */
export const SEARCH_WAIT_MS = 15_000;

/**
 * The reader for this view, once there is one.
 *
 * A PDF's reader is not there the moment its container is: the bytes are a fetch away, and the viewer
 * that registers it is a chunk of its own that arrives after them. `Ctrl+F` pressed in that gap used
 * to be answered at once with nothing — and, through `emptyMessage`, with "only PDFs can be searched",
 * about a PDF. So a search asked of a PDF that has no reader yet waits for one instead, up to
 * `SEARCH_WAIT_MS`, and gives up when the panel withdraws the question (`signal`) or the reader never
 * comes — a viewer that failed to load registers nothing, and a search that hung on it would be a
 * spinner over a file whose own view is already saying what went wrong.
 */
export function whenReader(ctx: ContainerContext, signal: AbortSignal): Promise<PdfFinder | undefined> {
    const known = readers.get(ctx);
    if (known) {
        return Promise.resolve(known);
    }
    if (signal.aborted) {
        return Promise.resolve(undefined);
    }
    return new Promise((resolve) => {
        const callers = waiting.get(ctx) ?? new Set();
        waiting.set(ctx, callers);
        const settle = (finder: PdfFinder | undefined): void => {
            callers.delete(arrived);
            clearTimeout(timer);
            signal.removeEventListener("abort", giveUp);
            resolve(finder);
        };
        const arrived = (finder: PdfFinder): void => settle(finder);
        const giveUp = (): void => settle(undefined);
        const timer = setTimeout(giveUp, SEARCH_WAIT_MS);
        signal.addEventListener("abort", giveUp, { once: true });
        callers.add(arrived);
    });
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
