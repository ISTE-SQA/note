import {
    containersById,
    ensureContainer,
    expanded,
    loadAncestors,
    loadPathTo,
    reveal,
    selectedContainerId
} from "@/state/containers";
import { activeContainerId } from "@/state/layout";
import { revealRequest } from "@/state/shell";
import { nextTick, watch } from "vue";
import { rowHeight, type FlatRow } from "./flatten";

/**
 * The sidebar follows the panes: switch tabs and the tree selects what that tab is showing, opens
 * whatever is closed above it and scrolls the row into view.
 *
 * VS Code calls this auto-reveal and mdeo-cloud does the same thing; both are right. A file tree is
 * how you answer "where is this, and what is next to it?", and a tree still showing where you were
 * three tabs ago answers it about the wrong thing. There is no setting for it: the tree has no other
 * job while a tab is in front of the user, and a preference here would be a preference about which of
 * two states is stale.
 *
 * It lives with the sidebar, not in the layout store, and it is set up by {@link ContainerTree} — a
 * closed sidebar is unmounted (see `ShellView`), so "only when the sidebar is open" needs no condition
 * anywhere, and opening one reveals immediately because the watcher is created with the tree.
 */
/**
 * The row the tree itself has just opened, and when.
 *
 * **A click in the tree must not move what it clicked.** Auto-reveal follows the panes, so opening a
 * row sets off a reveal of that same row a moment later — and `scrollIntoView({block:"nearest"})`
 * moves a row that is *clipped* by the edge of the viewport, which is exactly the row somebody is
 * most likely to be clicking near. The pointer is then over a different row, and the second click of
 * their double-click goes there: measured at 22px of movement, a lost double-click, and a preview tab
 * opened on a neighbour they never pointed at.
 *
 * Recorded here rather than inferred from the selection, which is what an earlier version of this did
 * and had to stop doing: `openContainer` selects before it opens, so *every* door — a search hit, the
 * palette, a plugin's `ui.open` — looked like a tree click and none of them scrolled. Only the tree's
 * own click handler writes this.
 */
let openedFromTheTree: { id: string; at: number } | undefined;

/** How long that claim holds. Long enough for the reveal it set off, short enough to be forgotten. */
const graceMs = 800;

/** Records that the tree's own click opened `id`, so the reveal it sets off leaves the row where it is. */
export function noteTreeClick(id: string): void {
    openedFromTheTree = { id, at: Date.now() };
}

/** One tree's reveal bookkeeping, shared by the steps below. */
interface RevealState {
    /** The tree's root element, when it is mounted. */
    readonly tree: () => HTMLElement | null | undefined;
    /** The flat list the tree is drawing; see {@link useAutoReveal}. */
    readonly visibleRows: () => readonly FlatRow[];
    /**
     * Which reveal is the current one. Everything below is asynchronous — ancestors arrive a request
     * per level, rows a render later — so a second tab switch while the first is still walking must
     * win, rather than have the two of them take turns scrolling the sidebar.
     */
    pass: number;
    /**
     * The rows the last reveal opened that were shut before it — and that nobody has touched since.
     *
     * **A reveal the user did not use is taken back by the next one.** Opening one mail unfolds the
     * account, the mailbox and a level of several thousand messages; switching to another tab used to
     * leave all of that standing, and the only way to fold it was to scroll up and find the chevrons.
     * So each reveal remembers exactly which rows it opened, and the next reveal — or a tab with nothing
     * in the tree behind it — shuts them again before it opens its own. Rows that were already open are
     * never in here: the tree only ever takes back what it did itself.
     *
     * **Any interaction with the tree keeps them.** A click, a key, a drag into it: the user has started
     * using the place they were shown, and folding it under them would be the tree changing its mind.
     * That is checked by listening on the sidebar rather than by comparing states, because "the user
     * opened this row" and "the reveal opened this row" leave the same entry in `expanded`.
     */
    openedByReveal: string[];
}

/** Shuts the rows the last reveal opened and nobody used. */
function foldTheLastReveal(state: RevealState): void {
    for (const key of state.openedByReveal) {
        expanded.delete(key);
    }
    state.openedByReveal = [];
}

/**
 * Makes the tree follow the panes; see the module comment. Set up by the tree itself, so it lives
 * exactly as long as the sidebar is open.
 */
export function useAutoReveal(
    tree: () => HTMLElement | null | undefined,
    /**
     * The flat list the tree is currently drawing. Passed in rather than recomputed here so that the
     * index this scrolls to and the index the tree renders at can never be two different answers.
     */
    visibleRows: () => readonly FlatRow[]
): void {
    const state: RevealState = { tree, visibleRows, pass: 0, openedByReveal: [] };

    function keepTheLastReveal(event: Event): void {
        // Shortcuts are not using the tree. Focus stays on a row after it is clicked, so switching tabs
        // from the keyboard lands its keydown here — and would keep every reveal it sets off.
        if (event instanceof KeyboardEvent && (event.ctrlKey || event.metaKey || event.altKey)) {
            return;
        }
        state.openedByReveal = [];
    }

    // Capture, so a row that stops the event for its own reasons still counts as having been used.
    const interactions = ["pointerdown", "keydown", "dragenter"] as const;
    watch(
        tree,
        (element, _before, onCleanup) => {
            if (!element) {
                return;
            }
            for (const type of interactions) {
                element.addEventListener(type, keepTheLastReveal, true);
            }
            onCleanup(() => {
                for (const type of interactions) {
                    element.removeEventListener(type, keepTheLastReveal, true);
                }
            });
        },
        { immediate: true }
    );

    watch(activeContainerId, (id) => void follow(state, id), { immediate: true });
    // After the one above, so that a tree opened by a request ends up at what was asked for.
    watch(
        revealRequest,
        (id) => {
            if (id) {
                revealRequest.value = undefined;
                void follow(state, id, { expand: true });
            }
        },
        { immediate: true }
    );
}

/** One reveal: open the way to `id`, take back the last reveal's rows, and bring the row on screen. */
async function follow(state: RevealState, id: string | undefined, options: { expand?: boolean } = {}): Promise<void> {
    const token = ++state.pass;
    // A blank tab, the start page, the agent: nothing in the tree corresponds, so the tree keeps
    // showing where the user was. Clearing the selection would lose it for no gain — but the
    // levels unfolded to get there go back, as they would for any other tab.
    if (!id) {
        foldTheLastReveal(state);
        return;
    }
    // The user clicked the link in the tree, which has already kept whatever was open.
    if (standingOnALinkTo(id)) {
        return;
    }
    try {
        // Both are cheap for anything the tree has already listed, and neither is skippable for a
        // tab restored by a reload: a container the sidebar has never reached knows its parent
        // only once it has been fetched, and `reveal` walks the cache and nothing else.
        await ensureContainer(id);
        await loadAncestors(id);
    } catch {
        // Deleted, or somebody else's. The tab shows that itself; the tree just stays put.
        if (token === state.pass) {
            foldTheLastReveal(state);
        }
        return;
    }
    if (token !== state.pass) {
        return;
    }
    // Folded and reopened in the same tick, so a level both reveals need — the mailbox, when the
    // user goes from one mail to the next — is never drawn shut in between, and is remembered as
    // this reveal's to take back.
    foldTheLastReveal(state);
    const openBefore = new Set(expanded);
    reveal(id, options);
    state.openedByReveal = [...expanded].filter((key) => !openBefore.has(key));
    // The levels are open; the row may still be on the third page of one of them, and a page after
    // the first is fetched by scrolling, which is the one thing a reveal cannot wait for somebody
    // to do. Ahead of `bringIntoView`, because until this returns there is no row to bring: its
    // attempts would run out against a level that is complete as far as it goes.
    await loadPathTo(id);
    if (token !== state.pass) {
        return;
    }
    await bringIntoView(state, id, token);
}

/**
 * The one case where following the panes would undo the user's own click: the highlight is on a
 * **link** and what opened is its target. Those are deliberately two different rows, and
 * the one the user can see — the one they clicked — is where they are in the tree.
 *
 * It used to also skip when the selection *was* the container, on the reasoning that the user had
 * just clicked it in the tree. That is true of a click in the tree and of nothing else:
 * `openContainer` (`components/search/navigate.ts`) selects before it opens, so every other door
 * — a search hit, a hit in the palette, an embed's caption, a plugin's `ui.open` — arrived here
 * already looking like a tree click and was dropped. The ancestors stayed shut and the row was
 * never scrolled to, which is "it does not reveal what I open" for everything except the tab
 * strip. Revealing a row that really was clicked in the tree costs nothing: its ancestors are open
 * because the row was visible, and `block: "nearest"` does not move a row that is already on
 * screen.
 */
function standingOnALinkTo(id: string): boolean {
    const selected = selectedContainerId.value;
    const container = selected ? containersById.get(selected) : undefined;
    return container !== undefined && container.linkTo === id;
}

/**
 * Scrolls the row into view once it exists. It does not exist yet at the point `reveal` returns:
 * each level it opened fetches its children, so the row appears somewhere between one tick and one
 * slow request later, and the only honest way to wait for a row is to look for it.
 *
 * `nearest` because a row already on screen must not move. Following the panes should be invisible
 * when the tree is already showing the right thing. The row's own `scroll-my-2` is the other half
 * of that: `nearest` parks a row that *was* off screen flush against the edge, which reads as "and
 * that is the last one" when there are forty more below it.
 */
async function bringIntoView(state: RevealState, id: string, token: number): Promise<void> {
    // The user pointed at this row a moment ago. It is on screen by definition, it is under their
    // pointer, and they may be halfway through a double-click on it. See {@link noteTreeClick}.
    if (openedFromTheTree?.id === id && Date.now() - openedFromTheTree.at < graceMs) {
        return;
    }
    for (let attempt = 0; attempt < 30 && token === state.pass; attempt++) {
        await nextTick();
        const row = state.tree()?.querySelector(`[data-container-id="${CSS.escape(id)}"]`);
        if (row) {
            row.scrollIntoView({ block: "nearest" });
            return;
        }
        // Not on screen is no longer the same as not there. Since the tree became a virtual list,
        // a row outside the rendered window has no element to scroll to — and waiting for one is
        // waiting for something that will only appear once the scroll has already happened. Its
        // index in the flat list is where it would be, which is enough to put it on screen; the
        // next pass then finds the element and does the `nearest` adjustment properly.
        if (scrollToIndex(state, id)) {
            continue;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
}

/**
 * Scrolls the viewport to where the row *would* be, by its position in the flat list.
 *
 * Answers whether it moved, so a row that is simply not in the tree yet still falls through to
 * the wait — the ancestors may not have finished loading.
 */
function scrollToIndex(state: RevealState, id: string): boolean {
    const element = state.tree();
    // Through the rows rather than from the sidebar body: the body wraps the scroll box, so
    // `closest` from it finds nothing.
    const viewport = element
        ?.querySelector<HTMLElement>("[data-testid=container-tree]")
        ?.closest<HTMLElement>("[data-slot=scroll-area-viewport]");
    if (!element || !viewport) {
        return false;
    }
    const index = state
        .visibleRows()
        .findIndex((row) => row.kind === "row" && (row.container.id === id || row.container.linkTo === id));
    if (index < 0) {
        return false;
    }
    const top = index * rowHeight.value;
    const alreadyThere =
        top >= viewport.scrollTop && top + rowHeight.value <= viewport.scrollTop + viewport.clientHeight;
    if (alreadyThere) {
        return false;
    }
    // Centred rather than flush: the row is arriving from off screen, and a row parked against the
    // edge reads as the last one in the tree.
    viewport.scrollTop = Math.max(0, top - viewport.clientHeight / 2);
    return true;
}
