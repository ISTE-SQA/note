import { compact } from "@/state/compact";
import { openBlankTab } from "@/state/layout";
import { showScreen } from "@/state/mobile";
import { reactive } from "vue";

/**
 * What the start page opens showing (Note.md §6.3).
 *
 * The page is a search box, and this module exists for the case where something *outside* the pane
 * has the query already: the palette's "search everything for …", and the shell's search command.
 *
 * A seed is addressed to a tab rather than broadcast, because a view group can have a start page in
 * more than one pane and only the one being opened should change under the reader. It is consumed on
 * arrival: it says what the page *opens* with, not what it is, and a tab that has been typed into must
 * not snap back to the seed when the layout re-renders.
 */
export interface StartSeed {
    /** Prefills the search box. */
    term?: string;
}

const seeds = reactive(new Map<string, StartSeed>());

/** The seed waiting for a start-page tab, if any. Reading it does not consume it; see {@link consumeSeed}. */
export function seedFor(tabId: string): StartSeed | undefined {
    return seeds.get(tabId);
}

/** Drops a tab's seed once the page has taken it, so a re-render does not apply it again. */
export function consumeSeed(tabId: string): void {
    seeds.delete(tabId);
}

/** Where the phone's Search screen keeps its term and finds its seed — it has no tab to be keyed by. */
export const SEARCH_SCREEN = "mobile-search";

/**
 * Opens the start page in the focused pane, with a term in its box if the caller has one.
 *
 * On the phone it is the Search screen instead. A start tab is a page you go somewhere *from*, and on
 * the phone a page is the whole screen and an entry in the tab list — so a search somebody gave up on
 * left a tab called "New tab" behind every time. The screen opens the result as a tab and leaves
 * nothing when it is closed.
 */
export async function openStartPage(seed: StartSeed = {}): Promise<void> {
    if (compact.value) {
        if (seed.term !== undefined) {
            seeds.set(SEARCH_SCREEN, seed);
        }
        showScreen("search");
        return;
    }
    const tabId = await openBlankTab("start");
    if (tabId && seed.term !== undefined) {
        seeds.set(tabId, seed);
    }
}
