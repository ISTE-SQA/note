import { logger } from "@/lib/logger";
import { router } from "@/router";
import { ensureContainer, select } from "@/state/containers";
import { ensureViewGroupsLoaded, openInLayout } from "@/state/layout";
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
export async function openContainer(containerId: string, options: { preview?: boolean } = {}): Promise<void> {
    try {
        await ensureContainer(containerId);
    } catch (error) {
        // The index and the ACL are checked on the same request, so this is almost always a container
        // deleted between indexing and clicking rather than a permission the user never had.
        logger.warn("could not open a container", containerId, error);
        toast.error("That container is no longer available");
        return;
    }
    // Keeps the sidebar's highlight in step. The layout owns what is *shown*; the selection is still
    // what the tree draws a highlight on and what its context menu acts on.
    select(containerId);

    if (router.currentRoute.value.name !== "shell" && router.currentRoute.value.name !== "container") {
        // Opening from the full search view: the shell has to be on screen before a tab in it means
        // anything. The layout is server-side state, so it is already loaded by the time we arrive.
        await router.push({ name: "shell" });
    }
    await ensureViewGroupsLoaded();
    openInLayout(containerId, { preview: options.preview === true });
}
