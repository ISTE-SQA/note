import { containersById, ensureContainer, loadAncestors, reveal, selectedContainerId } from "@/state/containers";
import { activeContainerId } from "@/state/layout";
import { nextTick, watch } from "vue";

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
export function useAutoReveal(tree: () => HTMLElement | null | undefined): void {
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
        if (!id || alreadyThere(id)) {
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
     * Whether the selection already points at what is showing. It means the user got here *from* the
     * tree a moment ago, and moving the highlight would undo their click — most visibly for a link
     * (§2.3), where the row that was clicked and the container that opened are deliberately two
     * different rows and the highlight belongs to the one they can see.
     */
    function alreadyThere(id: string): boolean {
        const selected = selectedContainerId.value;
        const container = selected ? containersById.get(selected) : undefined;
        return container !== undefined && (container.id === id || container.linkTo === id);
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
        for (let attempt = 0; attempt < 30 && token === pass; attempt++) {
            await nextTick();
            const row = tree()?.querySelector(`[data-container-id="${CSS.escape(id)}"]`);
            if (row) {
                row.scrollIntoView({ block: "nearest" });
                return;
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
    }
}
