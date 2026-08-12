import { openStartTab } from "@/state/layout";
import { reactive } from "vue";

/**
 * What the start page opens showing (Note.md §6.3).
 *
 * The page itself is a component with two boxes — search and the agent — and which of them is in front
 * is ordinary component state. This module exists for the other direction: something *outside* the pane
 * asking for a start page with a question already in it, which is what the palette's "search everything
 * for …" and the shell's search command both do.
 *
 * A seed is addressed to a tab rather than broadcast, because a view group can have a start page in
 * more than one pane and only the one being opened should change under the reader. It is consumed on
 * arrival: it says what the page *opens* as, not what it is, and a tab that has been typed into must
 * not snap back to the seed when the layout re-renders.
 */
export type StartMode = "search" | "agent";

export interface StartSeed {
    mode: StartMode;
    /** Prefills the search box. Ignored in agent mode, where a half-typed question is not a question. */
    term?: string;
}

const seeds = reactive(new Map<string, StartSeed>());

export function seedFor(tabId: string): StartSeed | undefined {
    return seeds.get(tabId);
}

export function consumeSeed(tabId: string): void {
    seeds.delete(tabId);
}

/** Opens the start page in the focused pane, showing whichever box the caller asked for. */
export async function openStartPage(seed: StartSeed = { mode: "search" }): Promise<void> {
    const tabId = await openStartTab();
    if (tabId) {
        seeds.set(tabId, seed);
    }
}
