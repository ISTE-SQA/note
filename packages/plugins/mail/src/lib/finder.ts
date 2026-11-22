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
import { boxOnScreen, revealIn } from "@note/ui/lib/reveal";
import { snippetAround } from "@note/ui/lib/snippet";

/**
 * `Ctrl+F` **in the mail you are reading**, answered by the mail that is drawn (ADR 0059).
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
 * **A message drawn as its original HTML is searched in its frame.** That body is a document of its
 * own — which is why a message hands over a *list* of roots rather than one element, and why the
 * highlight is painted through that document's own registry (`@note/ui/lib/find-text`). It is reachable
 * at all because the frame is same-origin: it carries no `allow-scripts`, so nothing in there can use
 * the origin, and `MailHtmlView.vue` already reads its document to measure the mail's height.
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
     * (ADR 0027) and is its own scope.
     */
    threadId?: string;
    /** Who sent it and when, for a row in a conversation of several. */
    label(): string;
    /**
     * What this message has on screen, or nothing while it is collapsed or loading.
     *
     * `roots` is a list because a mail drawn as its original is **two** trees: the sender's document,
     * inside the frame, and the message's own page around it — the attachment strip, an invitation
     * drawn as the event it is. They are searched in that order, which is the order they are read in.
     */
    drawn():
        | {
              /** The roots to read, in reading order. */
              roots: HTMLElement[];
              /**
               * This message's place in the reader's own page, which is what orders one message
               * against another. Not `roots[0]`: that one may be inside a frame, and a node in another
               * document cannot be compared with one out here.
               */
              where: HTMLElement;
              /** The scroller to move when a hit in here is clicked. */
              viewport: HTMLElement | undefined;
          }
        | undefined;
}

/**
 * Keyed by the message, and a **set** of them: the same mail can be drawn twice at once — read in a
 * folder's split in one tab and open on its own in another — which is the reasoning `registerThread`
 * already carries one file over.
 */
const bodies = new Map<string, Set<MailBodyFinder>>();

/** Adds a drawn mail body to those that can be searched; the returned function takes it away again. */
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
    /** Which of the message's drawn roots, since an offset only means anything inside one of them. */
    part: number;
    at: number;
    to: number;
}

/** Whether a locator names a place in a mail body: the message, the part and the range. */
export function isPlaceInMail(locator: unknown): locator is PlaceInMail {
    const place = locator as PlaceInMail | undefined;
    return (
        typeof place?.message === "string" &&
        typeof place?.part === "number" &&
        typeof place?.at === "number" &&
        typeof place?.to === "number"
    );
}

/** One tree a message has on screen, with the message it belongs to and where the reader would scroll. */
interface DrawnRoot {
    finder: MailBodyFinder;
    /** Its index in the message's own list, which is what a place carries. */
    part: number;
    root: HTMLElement;
    viewport: HTMLElement | undefined;
}

function rootsOf(finder: MailBodyFinder): DrawnRoot[] {
    const drawn = finder.drawn();
    if (!drawn) {
        return [];
    }
    return drawn.roots.map((root, part) => ({ finder, part, root, viewport: drawn.viewport }));
}

/** Every tree on screen, whatever it belongs to. */
function everyDrawn(): DrawnRoot[] {
    const found: DrawnRoot[] = [];
    for (const set of bodies.values()) {
        for (const finder of set) {
            found.push(...rootsOf(finder));
        }
    }
    return found;
}

/** What one scope has drawn, in the order it is read in. */
function drawnFor(scope: string): DrawnRoot[] {
    const messages: MailBodyFinder[] = [];
    for (const set of bodies.values()) {
        for (const finder of set) {
            if ((finder.messageId === scope || finder.threadId === scope) && finder.drawn()) {
                messages.push(finder);
            }
        }
    }
    // Reading order, which for a conversation is the order the messages are in on the screen — and is
    // not the order a `Map` hands its keys back in.
    messages.sort((left, right) => {
        const one = left.drawn()?.where;
        const other = right.drawn()?.where;
        if (!one || !other || one === other) {
            return 0;
        }
        return one.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
    });
    return messages.flatMap(rootsOf);
}

/**
 * Every occurrence of `query` in what this scope has drawn.
 *
 * A hit says which message it is in only when the answer covers more than one — "Anna Meier, 14:03" is
 * the only thing telling one row of a conversation from another, and a single mail's name is in the
 * pane behind the panel already (ADR 0059).
 */
export function findInMail(scope: string, query: string): ContainerSearchHit[] {
    const hits: ContainerSearchHit[] = [];
    const messages = new Set<string>();
    for (const drawn of drawnFor(scope)) {
        const flow = readTextFlow(drawn.root);
        for (const hit of findInFlow(flow, query)) {
            messages.add(drawn.finder.messageId);
            hits.push({
                id: `${drawn.finder.messageId}#${drawn.part}:${hit.start}`,
                // The **message**, not the scope: clicking this opens the mail these words are in, and
                // a conversation's places are places in the mails under it.
                containerId: drawn.finder.messageId,
                type: "mail-message",
                title: drawn.finder.label(),
                // The row is drawn by this plugin (`MailHitRow`), which reads the message's own
                // container for the face and the sender — so there is nothing useful to say here.
                icon: null,
                snippet: snippetAround(flow.text, hit.start, hit.end),
                locator: {
                    message: drawn.finder.messageId,
                    part: drawn.part,
                    at: hit.start,
                    to: hit.end
                } satisfies PlaceInMail
            });
        }
    }
    return messages.size > 1 ? hits : hits.map((hit) => ({ ...hit, title: "" }));
}

/**
 * Paints what the panel is listing, tree by tree, and clears the ones it is not listing.
 *
 * Over **every** drawn root rather than over the hits, because clearing is the other half of the job:
 * a mail that had three matches and now has none has to be told so, and the hits it no longer has are
 * not in the list to be iterated.
 */
export function markMail(hits: readonly ContainerSearchHit[], active?: string): void {
    for (const drawn of everyDrawn()) {
        const mine = hits.filter(
            (hit) =>
                isPlaceInMail(hit.locator) &&
                hit.locator.message === drawn.finder.messageId &&
                hit.locator.part === drawn.part
        );
        if (mine.length === 0) {
            clearHits(drawn.root);
            continue;
        }
        // Read again rather than remembered: a mail's pictures and embedded containers land after the
        // first render, and a map kept from the search would light up the wrong words rather than none.
        const flow = readTextFlow(drawn.root);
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
        paintHits(drawn.root, ranges, current);
    }
}

/**
 * Scrolls to one of them. `false` when that message is not drawn here after all — collapsed since the
 * search, or in another pane — and the caller's own fallback is then the right answer: expand the mail
 * and land on it, which is what a hit with no place has always done.
 */
export function showInMail(place: PlaceInMail): boolean {
    for (const finder of bodies.get(place.message) ?? []) {
        const drawn = rootsOf(finder)[place.part];
        if (!drawn) {
            continue;
        }
        const flow = readTextFlow(drawn.root);
        const element = elementOfHit(flow, { start: place.at, end: place.to } satisfies TextHit);
        if (!element) {
            continue;
        }
        if (drawn.viewport) {
            // Captured rather than looked up per frame: `revealIn` asks on every one of them while the
            // layout settles, and re-walking a mail sixty times a second to answer would cost more
            // than the scroll it is steering. As a box rather than as the element, because inside a
            // mail's own frame the two are not the same thing (`boxOnScreen`).
            void revealIn(drawn.viewport, () => (element.isConnected ? boxOnScreen(element) : null), {
                align: "center"
            });
        }
        return true;
    }
    return false;
}
