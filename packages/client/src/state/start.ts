import { openBlankTab } from "@/state/layout";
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

export function seedFor(tabId: string): StartSeed | undefined {
    return seeds.get(tabId);
}

export function consumeSeed(tabId: string): void {
    seeds.delete(tabId);
}

/** Opens the start page in the focused pane, with a term in its box if the caller has one. */
export async function openStartPage(seed: StartSeed = {}): Promise<void> {
    const tabId = await openBlankTab("start");
    if (tabId && seed.term !== undefined) {
        seeds.set(tabId, seed);
    }
}
