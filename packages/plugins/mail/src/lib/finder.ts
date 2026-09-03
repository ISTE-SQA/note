import type { ContainerSearchHit } from "@note/plugin-api";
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
 * `Ctrl+F` **in the mail you are reading**, answered by the mail that is drawn (ADR 0113).
 *
 * The account's panel searches four thousand mails and used to say the same thing about the one on
 * screen as about any of them — *this mail matched*, once, because the index holds one
 * `search_document` row per container. What somebody pressing `Ctrl+F` with a mail open in front of
 * them means is *where in this one*, and the only thing that can answer it is the view that rendered
 * the body: the markdown the mirror wrote is not what is on the screen, and nothing maps an offset in
 * it back into the tree it produced.
 *
 * So each message registers its drawn body here as it draws it, keyed by its own container — the same
 * shape `registerThread` uses in `navigators.ts`, and for the same reason: the container type holds
 * the seam and the view holds the element.
 *
 * **A message drawn as its original HTML is not searched.** That body is a sandboxed frame — a
 * document of its own with its own highlight registry — and the honest consequence is that a mail
 * shown as the sender sent it has no in-body hits. Nothing is lost by it: that mail is still a
 * container with an index row, so it is still found by the folder's section, one below.
 */

/** One message's body, as it is on screen. */
export interface MailBodyFinder {
    /** The message this is, so a hit can name the container it is in. */
    messageId: string;
    /**
     * What the panel asked about, when that is not the message itself — the conversation above it.
     *
     * A thread is a container holding messages, so a search of "this conversation" is a search of
     * every message it has drawn; a mail nobody replied to is a message hanging off the folder
     * (ADR 0090) and is its own scope.
     */
    threadId?: string;
    /** Who sent it and when, for a row in a conversation of several. */
    label(): string;
    /** The rendered body and the scroller around it, or nothing while it is collapsed or loading. */
    drawn(): { body: HTMLElement; viewport: HTMLElement | undefined } | undefined;
}

/**
 * Keyed by the message, and a **set** of them: the same mail can be drawn twice at once — read in a
 * folder's split in one tab and open on its own in another — which is the reasoning `registerThread`
 * already carries one file over.
 */
const bodies = new Map<string, Set<MailBodyFinder>>();

export function registerBody(finder: MailBodyFinder): () => void {
    const set = bodies.get(finder.messageId) ?? new Set<MailBodyFinder>();
    set.add(finder);
    bodies.set(finder.messageId, set);
    return () => {
        set.delete(finder);
        if (set.size === 0) {
            bodies.delete(finder.messageId);
        }
    };
}

/**
 * Where a hit is inside a drawn mail: which message, and a half-open range of the text on screen.
 *
 * The message is carried because a conversation's hits are spread over several of them, and the one
 * that has to be scrolled to — and expanded, if it has been collapsed since — is not the scope.
 */
export interface PlaceInMail {
    message: string;
    at: number;
    to: number;
}

export function isPlaceInMail(locator: unknown): locator is PlaceInMail {
    const place = locator as PlaceInMail | undefined;
    return typeof place?.message === "string" && typeof place?.at === "number" && typeof place?.to === "number";
}

/** Every body on screen, whatever it belongs to. */
function everyDrawn(): MailBodyFinder[] {
    const found: MailBodyFinder[] = [];
    for (const set of bodies.values()) {
        for (const finder of set) {
            if (finder.drawn()) {
                found.push(finder);
            }
        }
    }
    return found;
}

/** The bodies belonging to one scope, in the order they are drawn in. */
function drawnFor(scope: string): MailBodyFinder[] {
    const found: MailBodyFinder[] = [];
    for (const set of bodies.values()) {
        for (const finder of set) {
            if ((finder.messageId === scope || finder.threadId === scope) && finder.drawn()) {
                found.push(finder);
            }
        }
    }
    // Reading order, which for a conversation is the order the messages are in on the screen — and is
    // not the order a `Map` hands its keys back in.
    return found.sort((left, right) => {
        const one = left.drawn()?.body;
        const other = right.drawn()?.body;
        if (!one || !other || one === other) {
            return 0;
        }
        return one.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
    });
}

/**
 * Every occurrence of `query` in what this scope has drawn.
 *
 * `named` is whether a hit says which message it is in: a conversation of several needs it — "Anna
 * Meier, 14:03" is the only thing telling one row from another — and one mail on its own does not,
 * because its name is in the pane behind the panel (ADR 0064).
 */
export function findInMail(scope: string, query: string): ContainerSearchHit[] {
    const finders = drawnFor(scope);
    const named = finders.length > 1;
    const hits: ContainerSearchHit[] = [];
    for (const finder of finders) {
        const drawn = finder.drawn();
        if (!drawn) {
            continue;
        }
        const flow = readTextFlow(drawn.body);
        for (const hit of findInFlow(flow, query)) {
            hits.push({
                id: `${finder.messageId}#${hit.start}`,
                // The **message**, not the scope: clicking this opens the mail these words are in, and
                // a conversation's places are places in the mails under it.
                containerId: finder.messageId,
                type: "mail-message",
                title: named ? finder.label() : "",
                // The row is drawn by this plugin (`MailHitRow`), which reads the message's own
                // container for the face and the sender — so there is nothing useful to say here.
                icon: null,
                snippet: snippetAround(flow.text, hit.start, hit.end),
                locator: { message: finder.messageId, at: hit.start, to: hit.end } satisfies PlaceInMail
            });
        }
    }
    return hits;
}

/**
 * Paints what the panel is listing, message by message, and clears the bodies it is not listing.
 *
 * Over **every** drawn body rather than over the hits, because clearing is the other half of the job:
 * a mail that had three matches and now has none has to be told so, and the hits it no longer has are
 * not in the list to be iterated.
 */
export function markMail(hits: readonly ContainerSearchHit[], active?: string): void {
    for (const finder of everyDrawn()) {
        const drawn = finder.drawn();
        if (!drawn) {
            continue;
        }
        const mine = hits.filter((hit) => isPlaceInMail(hit.locator) && hit.locator.message === finder.messageId);
        if (mine.length === 0) {
            clearHits(drawn.body);
            continue;
        }
        // Read again rather than remembered: a mail's pictures and embedded containers land after the
        // first render, and a map kept from the search would light up the wrong words rather than none.
        const flow = readTextFlow(drawn.body);
        const ranges: Range[] = [];
        let current: Range | undefined;
        for (const hit of mine) {
            const place = hit.locator as PlaceInMail;
            const range = rangeOfHit(flow, { start: place.at, end: place.to } satisfies TextHit);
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
}

/**
 * Scrolls to one of them. `false` when that message is not drawn here after all — collapsed since the
 * search, or in another pane — and the caller's own fallback is then the right answer: expand the mail
 * and land on it, which is what a hit with no place has always done.
 */
export function showInMail(place: PlaceInMail): boolean {
    for (const finder of bodies.get(place.message) ?? []) {
        const drawn = finder.drawn();
        if (!drawn) {
            continue;
        }
        const flow = readTextFlow(drawn.body);
        const element = elementOfHit(flow, { start: place.at, end: place.to } satisfies TextHit);
        if (!element) {
            continue;
        }
        if (drawn.viewport) {
            // Captured rather than looked up per frame: `revealIn` asks on every one of them while the
            // layout settles, and re-walking a mail sixty times a second to answer would cost more
            // than the scroll it is steering.
            void revealIn(drawn.viewport, () => (element.isConnected ? element : null), { align: "center" });
        }
        return true;
    }
    return false;
}
