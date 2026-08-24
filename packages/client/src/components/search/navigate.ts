import { logger } from "@/lib/logger";
import { containerInstance, whenContainerShown } from "@/state/container-instances";
import type { ContainerSearchHit } from "@note/plugin-api";

/**
 * What any search surface can hand {@link openSearchHit}.
 *
 * A container's panel holds {@link ContainerSearchHit}; the palette and the start page hold the
 * index's `SearchHit`, which has no `id` because there a container is its own identity. The one
 * difference between them is that field, so it is the one thing made optional here.
 */
export type OpenableHit = Omit<ContainerSearchHit, "id"> & { id?: string };
import { router } from "@/router";
import { capturesSearch, isStructural } from "@/state/container-types";
import { ensureContainer, reveal, select } from "@/state/containers";
import { ensureViewGroupsLoaded, openInLayout } from "@/state/layout";
import { hasView } from "@/state/plugins";
import { forgetOpened, rememberOpened } from "@/state/recents";
import { toast } from "vue-sonner";

/**
 * Opening a container: a tab in the focused pane of the current view group (§6.3).
 *
 * This is the shell's single door. The palette, the full search view, a notification's action, a
 * sidebar row and a plugin's `ui.open` all come through here, so "what opening means" is decided once
 * — including the part that is easy to forget, which is that the container may be one the tree has
 * never loaded. The whole point of an index is that it reaches further than what is on screen.
 *
 * `preview` is VS Code's italic tab: a glance replaces the last glance, while anything the user asked
 * for by name stays. The sidebar passes `true`; a followed link does not.
 */
export async function openContainer(
    containerId: string,
    options: { preview?: boolean; keepSelection?: boolean; replace?: string } = {}
): Promise<void> {
    let container;
    try {
        container = await ensureContainer(containerId);
    } catch (error) {
        // The index and the ACL are checked on the same request, so this is almost always a container
        // deleted between indexing and clicking rather than a permission the user never had.
        logger.warn("could not open a container", containerId, error);
        toast.error("That container is no longer available");
        // And it must stop being offered: the shortlist is the one place that would keep proposing a
        // container the user can no longer open, once per start page, forever.
        forgetOpened(containerId);
        return;
    }
    /**
     * Deleted, but still readable — which is what soft deletion means on the server (restore, and the
     * exports that outlive what they exported). Nothing can be *done* with it, so opening it would be
     * a tab that fails on the first write, and the answer is the one above.
     */
    if (container.deletedAt) {
        logger.warn("refusing to open a deleted container", containerId);
        toast.error("That container is no longer available");
        forgetOpened(containerId);
        return;
    }
    // Keeps the sidebar's highlight in step. The layout owns what is *shown*; the selection is still
    // what the tree draws a highlight on and what its context menu acts on.
    if (!options.keepSelection) {
        select(containerId);
    }
    /**
     * A **link** (§2.3) is a way to reach something, so following one opens what it points at. The
     * highlight stays on the row that was clicked — that is where the user is in the tree, and moving
     * it to a target three folders away would scroll the sidebar out from under them.
     */
    if (container.linkTo) {
        await openContainer(container.linkTo, { ...options, keepSelection: true });
        return;
    }
    // Every way in comes through here, which is why the shortlist the start page offers is recorded
    // here too: one call site, one count per open, however the user got here.
    rememberOpened(containerId);

    if (router.currentRoute.value.name !== "shell" && router.currentRoute.value.name !== "container") {
        // Opening from the full search view: the shell has to be on screen before a tab in it means
        // anything. The layout is server-side state, so it is already loaded by the time we arrive.
        await router.push({ name: "shell" });
    }

    /**
     * A structural container is a **place**, and what opening one means depends on whether its plugin
     * has anything to draw for it.
     *
     * A directory does: a listing of what is in it, which is a perfectly good pane and the thing a
     * person means by "open that folder". A calendar's month or a wiki's file drawer does not — those
     * *are* their children — so opening one still means showing it where it lives, expanded in the
     * tree. Decided here rather than in the sidebar because every other door leads here too, and a
     * search hit on a folder must not behave differently from a double-click on the same row.
     *
     * The sidebar's *single* click never reaches this: a place is toggled by clicking it, which is
     * `ContainerRow.open`. This is the deliberate gesture — double-click, a search hit, `ui.open`.
     */
    if (isStructural(container.type) && !hasView(container.type)) {
        reveal(containerId, { expand: true });
        return;
    }

    await ensureViewGroupsLoaded();
    // `replace` names a tab whose subject has moved — see `OpenTabOptions.replace`.
    openInLayout(containerId, {
        preview: options.preview === true,
        ...(options.replace ? { replace: options.replace } : {})
    });
}

/**
 * Activating a hit in a container's search panel (ADR 0059).
 *
 * **Ask the instance first.** A hit may name a place *inside* the container the panel is attached to —
 * the eleventh occurrence of a word in a document — and opening a tab for that is opening a second
 * copy of what is already on screen. The instance mounted in this view is the only thing that can
 * scroll to it, and `state/container-instances.ts` is how it is reached.
 *
 * Everything else falls through to {@link openContainer}, which is also what a type with no `reveal`
 * gets: a hit under a folder is a different container, and opening it is exactly right. That fallback
 * is why the panel was useful before any plugin implemented a thing.
 *
 * A `reveal` that returns `false` has said "I cannot show that" — a message that has been deleted
 * underneath the list, a page the viewer has since closed — and is treated as if it were not there.
 */
export async function revealOrOpen(viewKey: string, hit: ContainerSearchHit): Promise<void> {
    const instance = containerInstance(viewKey);
    if (instance?.impl.reveal) {
        try {
            if ((await instance.impl.reveal(instance.ctx, hit)) !== false) {
                return;
            }
        } catch (error) {
            // A plugin that throws here has still been asked, and the container is still openable.
            logger.warn("a container type failed to reveal a search hit", instance.type, error);
        }
    }
    await openContainer(hit.containerId);
}

/**
 * The container a search hit should **open**, which is not always the container it names (ADR 0060).
 *
 * A type that declares `searchCapture` is claiming to be an application over everything beneath it,
 * so a hit inside its subtree opens *it*. The walk is over the ancestry the hit already carries —
 * root first, populated by the server so the UI can draw a breadcrumb without a query per hit — which
 * is why this costs nothing and needs no round trip.
 *
 * **Outermost, not nearest.** A RocketChat message's path is `… / server / group / channel / message`,
 * and where two capturing claims nest the outer one is the application while the inner is a view
 * inside it. A channel is not a smaller RocketChat.
 *
 * A hit whose ancestry the ACL trimmed resolves to whatever is visible, which is the correct answer
 * and not always the expected one.
 */
export function captureFor(hit: OpenableHit): { id: string; title: string } | undefined {
    return hit.path?.find((entry) => capturesSearch(entry.type));
}

/**
 * Opening a search hit, from any surface: the palette, the start page, a container's own panel.
 *
 * Three things in order, and the order is the whole of it — resolve what should open, open it, then
 * hand it the hit. The last two are not simultaneous: the tab appears before the plugin's bundle has
 * necessarily finished loading, so the reveal waits on the instance rather than on a timer.
 *
 * `viewKey` is the panel's own view, when the caller has one. A container's search panel passes it so
 * that a hit *inside what is already open* is revealed in place rather than opening a second copy of
 * it; the palette has no view of its own and passes nothing.
 */
export async function openSearchHit(hit: OpenableHit, options: { viewKey?: string } = {}): Promise<void> {
    /**
     * The index's hit has no `id` of its own, because a container **is** its identity there — only a
     * find-in-view returns several hits on one container and needs to tell them apart. Filling it in
     * here is what lets the palette, the start page and a container's panel all hand the same door
     * the hit they happen to hold.
     */
    const whole: ContainerSearchHit = { ...hit, id: hit.id ?? hit.containerId };
    // Already open in the view that asked: the instance is right there, and revealing beats opening.
    if (options.viewKey) {
        const instance = containerInstance(options.viewKey);
        if (instance?.containerId === whole.containerId || instance?.impl.reveal) {
            await revealOrOpen(options.viewKey, whole);
            return;
        }
    }

    const capture = captureFor(whole);
    if (!capture || capture.id === whole.containerId) {
        await openContainer(whole.containerId);
        return;
    }

    await openContainer(capture.id);
    /**
     * Waited for **by container**, not by tab.
     *
     * `openContainer` may have had to create a workspace before it could put a tab in one, and until
     * that lands there is no active tab to name — which is exactly what a reveal after a capture runs
     * into, because capture is most useful from the palette and the palette is most useful when
     * nothing is open. Reading `activeTabId` here returned `undefined` and the reveal was dropped in
     * silence; the container is the thing this call actually knows about.
     */
    whenContainerShown(capture.id, (instance) => {
        void revealOrOpen(instance.viewKey, whole);
    });
}
