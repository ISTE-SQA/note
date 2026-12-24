import { logger } from "@/lib/logger";
import { runningOnMac } from "@/lib/window-controls";
import { containersById, ensureContainer, homeContainer, loadAncestors } from "@/state/containers";
import { activeContainerId, activeGroup, activeLayout } from "@/state/layout";
import { activePane } from "@/lib/layout-tree";
import { tabTitle } from "@/state/tab-label";
import type { Container } from "@note/protocol";
import { computed, watch, type ComputedRef } from "vue";

/** Where the focused tab is: the workspace, the folders above what it shows, and what it shows. */
export interface Place {
    /** Absent on the rail's `+`, which is no workspace. */
    workspace?: string;
    /** From the top of the sidebar down, as far up as this account can read. */
    folders: { id: string; title: string }[];
    /** Absent on the start page, which is nowhere yet. */
    title?: string;
}

/** The {@link Place} in front, from what is already loaded; {@link watchPlace} is what loads the rest. */
export const place: ComputedRef<Place> = computed(() => {
    const group = activeGroup.value;
    if (!group) {
        return { folders: [] };
    }
    const pane = activeLayout.value ? activePane(activeLayout.value) : undefined;
    const tab = pane?.tabs.find((candidate) => candidate.id === pane.activeTabId);
    const named = tab !== undefined && (tab.containerId !== null || tab.kind !== "start");
    return {
        workspace: group.name.trim() || "Untitled",
        folders: tab?.containerId ? foldersAbove(tab.containerId) : [],
        ...(named && { title: tabTitle(tab) })
    };
});

/**
 * The containers above `id` that are loaded, outermost first. Without this account's own root, which
 * holds everything and is a row in no tree: the sidebar lists what is in it.
 */
function foldersAbove(id: string): { id: string; title: string }[] {
    const above: Container[] = [];
    let next = containersById.get(id)?.parentId;
    while (next && next !== id && !above.some((container) => container.id === next)) {
        const parent = containersById.get(next);
        if (!parent || parent.id === homeContainer.value?.id) {
            break;
        }
        above.unshift(parent);
        next = parent.parentId;
    }
    return above.map((container) => ({ id: container.id, title: container.title || "Untitled" }));
}

/** What a window at `where` is called in Mission Control and the Window menu. */
export function windowTitle(where: Place): string {
    return [where.title, where.workspace].filter(Boolean).join(" — ") || "Note";
}

/**
 * Keeps {@link place} complete, and names the window after it, until the returned function is called.
 *
 * On a Mac only, where the title row shows it: the folders of a container opened from a search hit are
 * a request per level, and nothing else on screen needs them while the sidebar is closed.
 */
export function watchPlace(): () => void {
    if (!runningOnMac()) {
        return () => {};
    }
    const stopLoading = watch(
        // The parent as well, so that a container moved while it is open has its new folders loaded.
        () => [activeContainerId.value, containersById.get(activeContainerId.value ?? "")?.parentId] as const,
        ([id]) => {
            if (id) {
                void ensureContainer(id)
                    .then(() => loadAncestors(id))
                    .catch((error: unknown) => logger.warn("could not load where a container is", id, error));
            }
        },
        { immediate: true }
    );
    const stopNaming = watch(
        () => windowTitle(place.value),
        (title) => (document.title = title),
        { immediate: true }
    );
    return () => {
        stopLoading();
        stopNaming();
        document.title = "Note";
    };
}
