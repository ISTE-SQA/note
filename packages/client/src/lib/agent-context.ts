import { leaves } from "@/lib/layout-tree";
import { activeGroup } from "@/state/layout";

/**
 * What the agent is shown: the containers the active view group has open (Note.md §8.1).
 *
 * Read at send time rather than held, because tabs open and close between turns and the context of a
 * question is what was on screen when it was asked. It lives here rather than in `ChatView` because
 * three surfaces now ask the same question — the panel, a chat in a tab, and the start page's agent
 * box, which sends the first message of a conversation that has no container yet.
 */
export function agentContext(options: { without?: string } = {}): string[] {
    const layout = activeGroup.value?.layout;
    if (!layout) {
        return [];
    }
    const ids = leaves(layout)
        .flatMap((pane) => pane.tabs.map((tab) => tab.containerId))
        // Start tabs show no container, and a chat asking about itself is a loop with nothing in it.
        .filter((id): id is string => id !== null && id !== options.without);
    return [...new Set(ids)];
}
