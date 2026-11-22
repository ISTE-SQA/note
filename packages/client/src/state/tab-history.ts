import { shallowReactive } from "vue";

/**
 * **Back, inside a view** (`UiApi.backStep`).
 *
 * A mail client too narrow for two columns shows the conversation *instead of* the list, a chat
 * client the room instead of the rail. Nothing about the tab changed — the same container is on
 * screen — but the reader went somewhere and expects to be able to come back. The view draws its own
 * back arrow for that, and tells the shell too, so that `Alt+←` and a mouse's back button do the same
 * thing (`goBack` in `state/layout.ts`). The view takes the step back when it no longer applies (the
 * pane widened, the conversation closed). Steps stack, and the newest is what back undoes.
 *
 * There is deliberately no back button in the tab strip and no history of *containers*: following a
 * link opens a tab (a temporary one, `ui.open`), and the strip is where the reader finds their way
 * back to it. In memory only.
 */

/** A place inside a view that back returns from. */
export interface ViewStep {
    /** What back leads to: "Inbox". */
    label: string;
    go: () => void;
}

/** By tab id. Each list is replaced rather than mutated, so the map alone is reactive. */
const steps = shallowReactive(new Map<string, readonly ViewStep[]>());

function setSteps(tabId: string, list: readonly ViewStep[]): void {
    if (list.length > 0) {
        steps.set(tabId, list);
    } else {
        steps.delete(tabId);
    }
}

/**
 * Offers back a step inside a view. Returns the way to take it back again, which the view calls the
 * moment the step stops applying — and which is harmless to call twice, or after back already took it.
 */
export function pushViewStep(tabId: string, step: ViewStep): () => void {
    steps.set(tabId, [...(steps.get(tabId) ?? []), step]);
    return () =>
        setSteps(
            tabId,
            (steps.get(tabId) ?? []).filter((candidate) => candidate !== step)
        );
}

/** The step back would take, newest first. */
export function topViewStep(tabId: string): ViewStep | undefined {
    return steps.get(tabId)?.at(-1);
}

/** Takes the newest step off and returns it, for back to run. */
export function popViewStep(tabId: string): ViewStep | undefined {
    const top = topViewStep(tabId);
    if (top) {
        setSteps(tabId, steps.get(tabId)!.slice(0, -1));
    }
    return top;
}

/** Whether a view in this tab has a step back registered — what `Alt+←` and the back button act on. */
export function canGoBack(tabId: string | undefined): boolean {
    return tabId !== undefined && topViewStep(tabId) !== undefined;
}

/**
 * Forgets the steps of every tab that is no longer open. `live` is the layout store's set of view keys
 * (`tab:<id>`), the same one view state is retained by.
 */
export function retainViewSteps(live: ReadonlySet<string>): void {
    for (const tabId of [...steps.keys()]) {
        if (!live.has(`tab:${tabId}`)) {
            steps.delete(tabId);
        }
    }
}
