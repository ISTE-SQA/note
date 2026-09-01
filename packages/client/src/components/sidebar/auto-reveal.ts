import { containersById, ensureContainer, loadAncestors, reveal, selectedContainerId } from "@/state/containers";
import { activeContainerId } from "@/state/layout";
import { nextTick, watch } from "vue";
import { ROW_HEIGHT, type FlatRow } from "./flatten";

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

export function noteTreeClick(id: string): void {
    openedFromTheTree = { id, at: Date.now() };
}

export function useAutoReveal(
    tree: () => HTMLElement | null | undefined,
    /**
     * The flat list the tree is currently drawing. Passed in rather than recomputed here so that the
     * index this scrolls to and the index the tree renders at can never be two different answers.
     */
    visibleRows: () => readonly FlatRow[]
): void {
    /**
     * Which reveal is the current one. Everything below is asynchronous — ancestors arrive a request
     * per level, rows a render later — so a second tab switch while the first is still walking must
     * win, rather than have the two of them take turns scrolling the sidebar.
     */
    let pass = 0;

    watch(activeContainerId, (id) => void follow(id), { immediate: true });

    async function follow(id: string | undefined): Promise<void> {
        const token = ++pass;
        // A blank tab, the start page, the agent: nothing in the tree corresponds, so the tree keeps
        // showing where the user was. Clearing the selection would lose it for no gain.
        if (!id || standingOnALinkTo(id)) {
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
            return;
        }
        if (token !== pass) {
            return;
        }
        reveal(id);
        await bringIntoView(id, token);
    }

    /**
     * The one case where following the panes would undo the user's own click: the highlight is on a
     * **link** (§2.3) and what opened is its target. Those are deliberately two different rows, and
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
    async function bringIntoView(id: string, token: number): Promise<void> {
        // The user pointed at this row a moment ago. It is on screen by definition, it is under their
        // pointer, and they may be halfway through a double-click on it. See {@link noteTreeClick}.
        if (openedFromTheTree?.id === id && Date.now() - openedFromTheTree.at < graceMs) {
            return;
        }
        for (let attempt = 0; attempt < 30 && token === pass; attempt++) {
            await nextTick();
            const row = tree()?.querySelector(`[data-container-id="${CSS.escape(id)}"]`);
            if (row) {
                row.scrollIntoView({ block: "nearest" });
                return;
            }
            // Not on screen is no longer the same as not there. Since the tree became a virtual list,
            // a row outside the rendered window has no element to scroll to — and waiting for one is
            // waiting for something that will only appear once the scroll has already happened. Its
            // index in the flat list is where it would be, which is enough to put it on screen; the
            // next pass then finds the element and does the `nearest` adjustment properly.
            if (scrollToIndex(id)) {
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
    function scrollToIndex(id: string): boolean {
        const element = tree();
        // Through the rows rather than from the sidebar body: the body wraps the scroll box, so
        // `closest` from it finds nothing.
        const viewport = element
            ?.querySelector<HTMLElement>("[data-testid=container-tree]")
            ?.closest<HTMLElement>("[data-slot=scroll-area-viewport]");
        if (!element || !viewport) {
            return false;
        }
        const index = visibleRows().findIndex(
            (row) => row.kind === "row" && (row.container.id === id || row.container.linkTo === id)
        );
        if (index < 0) {
            return false;
        }
        const top = index * ROW_HEIGHT;
        const alreadyThere =
            top >= viewport.scrollTop && top + ROW_HEIGHT <= viewport.scrollTop + viewport.clientHeight;
        if (alreadyThere) {
            return false;
        }
        // Centred rather than flush: the row is arriving from off screen, and a row parked against the
        // edge reads as the last one in the tree.
        viewport.scrollTop = Math.max(0, top - viewport.clientHeight / 2);
        return true;
    }
}
