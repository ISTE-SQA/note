import type { ContainerContext, ContainerSearchHit } from "@note/plugin-api";
import {
    clearHits,
    elementOfHit,
    findInFlow,
    paintHits,
    rangeOfHit,
    readTextFlow,
    type TextHit
} from "@note/ui/lib/find-text";
import { revealIn } from "@note/ui/lib/reveal";
import { snippetAround } from "@note/ui/lib/snippet";

/**
 * `Ctrl+F` **in the page**, answered by the page that is drawn (ADR 0059).
 *
 * The panel used to ask the platform's index about a wiki page and get back one row saying *this page
 * matched*, because there is one `search_document` row per container — while the words the reader is
 * looking for are on the screen in front of them, seven times. The wiki itself was still asked, and
 * still answers about every other page, so the panel was good at the whole wiki and useless about the
 * page somebody was standing on.
 *
 * The page's own scope is therefore claimed (`searchContext`), and this is what answers it. The text
 * searched is the text that was **rendered** — `@note/ui/lib/find-text` walks the tree — because the
 * markdown the mirror wrote is not on screen and nothing maps an offset in it back into the tree it
 * produced. A hit is a place in that flow, and the same walk turns the place back into a `Range` to
 * scroll to and to light up.
 *
 * The view registers itself here, exactly as the mail client and the chat client register a navigator
 * (ADR 0028): only the mounted instance has the element, and the container type has to reach it.
 */

/** The page as it is on screen, for the one instance that is drawing it. */
export interface PageFinder {
    /**
     * The rendered body and the scroller around it, or nothing while the page is still loading.
     *
     * Both, because a hit is useless without the second: `revealIn` moves **one** viewport on purpose,
     * where `scrollIntoView` walks every scroller between the element and the window and slides the
     * whole shell under the tab strip.
     */
    drawn(): { body: HTMLElement; viewport: HTMLElement | undefined } | undefined;
}

const finders = new WeakMap<ContainerContext, PageFinder>();

/**
 * Makes a view's drawn page searchable from its context; the returned function forgets it again
 * — unless another has taken its place since.
 */
export function registerFinder(ctx: ContainerContext, finder: PageFinder): () => void {
    finders.set(ctx, finder);
    return () => {
        if (finders.get(ctx) === finder) {
            finders.delete(ctx);
        }
    };
}

/**
 * Where a hit is inside a drawn page: a half-open range of the text a reader can see.
 *
 * Opaque to the shell, like every locator (ADR 0059) — and **not** an offset into the markdown, which
 * is a different string with different lengths in it.
 */
export interface PlaceInPage {
    at: number;
    to: number;
}

/** Whether a locator names a range of text in a drawn page. */
export function isPlaceInPage(locator: unknown): locator is PlaceInPage {
    const place = locator as PlaceInPage | undefined;
    return typeof place?.at === "number" && typeof place?.to === "number";
}

/** Every occurrence of `query` in the page this view has drawn, in reading order. */
export function findInPage(ctx: ContainerContext, query: string): ContainerSearchHit[] {
    const drawn = finders.get(ctx)?.drawn();
    if (!drawn) {
        return [];
    }
    const flow = readTextFlow(drawn.body);
    const container = ctx.container.value;
    return findInFlow(flow, query).map((hit) => ({
        // The offset, not the ordinal: a list keyed by "the third match" changes identity when the
        // page updates from the wiki above it, and the row under the keyboard moves.
        id: `${ctx.containerId}#${hit.start}`,
        containerId: ctx.containerId,
        type: container.type,
        /**
         * **Nothing** (ADR 0059).
         *
         * A row's first line is where the hit is, and these are all in the page the reader is looking
         * at — whose name is in the tab strip and at the top of the pane. The quoted text is the whole
         * of what tells one of these rows from another.
         */
        title: "",
        icon: container.icon ?? null,
        snippet: snippetAround(flow.text, hit.start, hit.end),
        locator: { at: hit.start, to: hit.end } satisfies PlaceInPage
    }));
}

/**
 * Paints what the panel is listing, and stops when it lists nothing (ADR 0059).
 *
 * The flow is read again rather than remembered: the page is live — the mirror rewrites the document
 * when the wiki changes, and pictures and embedded media land after the first render — so a map kept
 * from the search would light up the wrong words rather than none.
 */
export function markPage(ctx: ContainerContext, hits: readonly ContainerSearchHit[], active?: string): void {
    const drawn = finders.get(ctx)?.drawn();
    if (!drawn) {
        return;
    }
    if (hits.length === 0) {
        clearHits(drawn.body);
        return;
    }
    const flow = readTextFlow(drawn.body);
    const ranges: Range[] = [];
    let current: Range | undefined;
    for (const hit of hits) {
        const place = hit.locator;
        if (!isPlaceInPage(place)) {
            continue;
        }
        const range = rangeOfHit(flow, { start: place.at, end: place.to });
        if (!range) {
            continue;
        }
        ranges.push(range);
        if (hit.id === active) {
            current = range;
        }
    }
    paintHits(drawn.body, ranges, current);
}

/** Scrolls to one of them and makes it the current one. `false` when the page is not drawn here. */
export function showInPage(ctx: ContainerContext, place: PlaceInPage): boolean {
    const drawn = finders.get(ctx)?.drawn();
    if (!drawn) {
        return false;
    }
    const flow = readTextFlow(drawn.body);
    const element = elementOfHit(flow, { start: place.at, end: place.to } satisfies TextHit);
    if (!element) {
        return false;
    }
    if (drawn.viewport) {
        // The page's own scroller and nothing above it, and it keeps correcting while embeds and
        // pictures land — which on a wiki page is most of the first second (`@note/ui/lib/reveal`).
        //
        // The element is captured rather than looked up again on every frame: `revealIn` asks each
        // time, and re-walking a whole page sixty times a second to answer would cost more than the
        // scroll it is steering. `isConnected` is what ends the loop if the mirror redraws the page
        // underneath it, which is the only way the node can go.
        void revealIn(drawn.viewport, () => (element.isConnected ? element : null), { align: "center" });
    }
    // Nothing is painted here: going somewhere and lighting it up are two questions, and the panel
    // asks the second one on its own — clicking a row makes it the current hit, which is a `markHits`
    // with a new `active` in it.
    return true;
}
