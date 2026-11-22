import { containerIcon, resolveIcon } from "@/components/sidebar/icons";
import { logger } from "@/lib/logger";
import { containersById, ensureContainer } from "@/state/containers";
import { pluginViewLabel } from "@/state/plugin-views";
import type { LayoutTab } from "@note/protocol";
import { Compass } from "@lucide/vue";
import type { Component } from "vue";

/**
 * What a tab is called and what it looks like, for the phone's header and tab lists — the same answers
 * the desktop tab strip gives (`TabStrip.vue`).
 */
export function tabTitle(tab: LayoutTab): string {
    if (tab.containerId === null) {
        return pluginViewLabel(tab.kind)?.title ?? "New tab";
    }
    return containersById.get(tab.containerId)?.title || "Untitled";
}

/**
 * The glyph a tab shows: its container's icon, or for a plugin view the icon the view declared (a compass
 * when it declared none).
 */
export function tabIcon(tab: LayoutTab): Component {
    if (tab.containerId === null) {
        const label = pluginViewLabel(tab.kind);
        return label?.icon ? resolveIcon(label.icon) : Compass;
    }
    const container = containersById.get(tab.containerId);
    return container ? containerIcon(container) : resolveIcon(null);
}

const requested = new Set<string>();

/**
 * Loads the containers behind tabs that are not in the store yet, once each. A restored layout names
 * containers nothing else on screen has asked for, and without them every row would read "Untitled".
 */
export function loadTabContainers(tabs: readonly LayoutTab[]): void {
    for (const tab of tabs) {
        const id = tab.containerId;
        if (id === null || containersById.has(id) || requested.has(id)) {
            continue;
        }
        requested.add(id);
        void ensureContainer(id).catch((error) => {
            logger.warn("could not load the container behind a tab", id, error);
        });
    }
}
