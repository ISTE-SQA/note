import type { DetachedViews } from "@/state/view-state";
import { shallowReactive } from "vue";

/**
 * **A tab has a history**, the way a browser tab does: following a link replaces what is in it, and
 * the back button in its strip goes back (`TabStrip.vue`).
 *
 * Two kinds of step, and the back button takes the nearer one first:
 *
 * - **A view's own step.** A mail client too narrow for two columns shows the conversation *instead
 *   of* the list, a chat client the room instead of the rail. Nothing about the tab changed — the
 *   same container is on screen — but the reader went somewhere and expects to be able to come back.
 *   The view says so with `ui.backStep` and takes it back when it no longer applies (the pane
 *   widened, the conversation closed). Steps stack, and the newest is what back undoes: a folder
 *   picked and then a mail opened in it is two steps, undone mail first.
 * - **A visit.** `ui.open(id, { navigate: true })` — a wiki link — puts another container in the
 *   tab, and the one it replaced is remembered here along with the view state it had (the scroll
 *   offset, the filter, the open thread: `state/view-state.ts`), so going back lands where the reader
 *   left, not at the top of a freshly mounted page.
 *
 * **In memory only.** The layout is persisted and the history is not: a reload is a new session, and
 * a browser does not promise a back stack across one either. It is also why the stored layout schema
 * did not have to change.
 *
 * Nothing here touches the layout. The moves that do — replace the container, swap the view state —
 * are `navigateTab`, `goBack` and `goForward` in `state/layout.ts`, which is what imports this.
 */

/** A container the tab showed, and what its view was holding when the reader left it. */
export interface Visit {
    containerId: string;
    views: DetachedViews;
}

interface History {
    back: readonly Visit[];
    forward: readonly Visit[];
}

/** A place inside a view that back returns from (`UiApi.backStep`). */
export interface ViewStep {
    /** What back leads to, for the button's tooltip: "Back to Inbox". */
    label: string;
    go: () => void;
}

/** Enough to go back through a long reading session, few enough that stale view state cannot pile up. */
const MAX_VISITS = 50;

/** By tab id. Each history is replaced rather than mutated, so the map alone is reactive. */
const histories = shallowReactive(new Map<string, History>());
const steps = shallowReactive(new Map<string, readonly ViewStep[]>());

const EMPTY: History = { back: [], forward: [] };

function historyOf(tabId: string): History {
    return histories.get(tabId) ?? EMPTY;
}

/** A new visit: the page being left goes on the back stack, and forward is gone, as in a browser. */
export function recordVisit(tabId: string, left: Visit): void {
    histories.set(tabId, { back: [...historyOf(tabId).back, left].slice(-MAX_VISITS), forward: [] });
}

/** Takes the newest visit off one stack and puts `leaving` on the other. `undefined` when there is none. */
export function stepThrough(tabId: string, direction: "back" | "forward", leaving: Visit): Visit | undefined {
    const history = historyOf(tabId);
    const from = direction === "back" ? history.back : history.forward;
    const target = from.at(-1);
    if (!target) {
        return undefined;
    }
    const rest = from.slice(0, -1);
    const to = [...(direction === "back" ? history.forward : history.back), leaving].slice(-MAX_VISITS);
    histories.set(tabId, direction === "back" ? { back: rest, forward: to } : { back: to, forward: rest });
    return target;
}

/** The container back would return to, for the tooltip. */
export function previousVisit(tabId: string): Visit | undefined {
    return historyOf(tabId).back.at(-1);
}

export function nextVisit(tabId: string): Visit | undefined {
    return historyOf(tabId).forward.at(-1);
}

/**
 * Offers back a step inside a view. Returns the way to take it back again, which the view calls the
 * moment the step stops applying — and which is harmless to call twice, or after back already took it.
 */
export function pushViewStep(tabId: string, step: ViewStep): () => void {
    steps.set(tabId, [...(steps.get(tabId) ?? []), step]);
    return () => {
        const left = (steps.get(tabId) ?? []).filter((candidate) => candidate !== step);
        if (left.length > 0) {
            steps.set(tabId, left);
        } else {
            steps.delete(tabId);
        }
    };
}

/** The step back would take, newest first. */
export function topViewStep(tabId: string): ViewStep | undefined {
    return steps.get(tabId)?.at(-1);
}

/** Takes the newest step off and returns it, for back to run. */
export function popViewStep(tabId: string): ViewStep | undefined {
    const top = topViewStep(tabId);
    if (top) {
        const left = steps.get(tabId)!.slice(0, -1);
        if (left.length > 0) {
            steps.set(tabId, left);
        } else {
            steps.delete(tabId);
        }
    }
    return top;
}

export function canGoBack(tabId: string | undefined): boolean {
    return tabId !== undefined && (topViewStep(tabId) !== undefined || historyOf(tabId).back.length > 0);
}

export function canGoForward(tabId: string | undefined): boolean {
    return tabId !== undefined && historyOf(tabId).forward.length > 0;
}

/**
 * Forgets the history of every tab that is no longer open. `live` is the layout store's set of view
 * keys (`tab:<id>`), the same one view state is retained by.
 */
export function retainTabHistories(live: ReadonlySet<string>): void {
    for (const tabId of [...histories.keys()]) {
        if (!live.has(`tab:${tabId}`)) {
            histories.delete(tabId);
        }
    }
    for (const tabId of [...steps.keys()]) {
        if (!live.has(`tab:${tabId}`)) {
            steps.delete(tabId);
        }
    }
}

/** A container that is gone is not somewhere back can take anybody. */
export function forgetVisitsTo(containerId: string): void {
    for (const [tabId, history] of [...histories]) {
        const keep = (visit: Visit) => visit.containerId !== containerId;
        if (!history.back.every(keep) || !history.forward.every(keep)) {
            histories.set(tabId, { back: history.back.filter(keep), forward: history.forward.filter(keep) });
        }
    }
}
