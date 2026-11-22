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
 *
 * An empty tab has no container to be named after, and is named after what it is instead.
 *
 * A tab holding a plugin's own view is named by that plugin (ADR 0052) — the agent's empty tab says
 * "New chat" because the chat plugin says so, not because this file knows what a chat is.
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
        // A compass for the start page, which is a place to set off from rather than a document. A
        // plugin's own tab wears whatever that plugin asked for — the agent's, the same spark as the
        // button that opened it.
        const label = pluginViewLabel(tab.kind);
        return label?.icon ? resolveIcon(label.icon) : Compass;
    }
    const container = containersById.get(tab.containerId);
    // Through `containerIcon`, so a tab wears the same glyph as the row that opened it — including a
    // type's own drawing and this user's override for the type, neither of which a bare `icon` has.
    return container ? containerIcon(container) : resolveIcon(null);
}

const requested = new Set<string>();

/**
 * Loads the containers behind tabs that are not in the store yet, once each. A restored layout names
 * containers nothing else on screen has asked for, and without them every row would read "Untitled".
 */
export function loadTabContainers(tabs: readonly LayoutTab[]): void {
    requestTabContainers(tabs, requested);
}

/**
 * Loads the container behind each of `tabs` that is neither in the store nor already in `requested`,
 * adding it there — so each set asks once per container, and a failure is logged rather than thrown.
 */
export function requestTabContainers(tabs: readonly LayoutTab[], requested: Set<string>): void {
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
