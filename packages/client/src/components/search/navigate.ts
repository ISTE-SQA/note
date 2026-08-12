import { logger } from "@/lib/logger";
import { router } from "@/router";
import { ensureContainer, select } from "@/state/containers";
import { toast } from "vue-sonner";

/**
 * Opening a hit. Shared by the palette and the full view because a search result is a container the
 * tree has very probably never loaded — the whole point of an index is that it reaches further than
 * what is on screen — and selecting an id the cache does not know about would leave the shell showing
 * nothing at all.
 *
 * Milestone 5 turns this into "open a tab in the current view group"; until the pane layout exists,
 * the shell shows one container at a time and this is what opening means.
 */
export async function openContainer(containerId: string): Promise<void> {
    try {
        await ensureContainer(containerId);
    } catch (error) {
        // The index and the ACL are checked on the same request, so this is almost always a container
        // deleted between indexing and clicking rather than a permission the user never had.
        logger.warn("could not open a search hit", containerId, error);
        toast.error("That container is no longer available");
        return;
    }
    select(containerId);
    if (router.currentRoute.value.name !== "shell") {
        await router.push({ name: "shell" });
    }
}
