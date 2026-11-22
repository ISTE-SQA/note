import type { CornerButton } from "@note/plugin-api";
import { shallowReactive } from "vue";

/**
 * The buttons floating over the bottom right corner of the panes (ADR 0052).
 *
 * One list, held by the shell, because the corner is the shell's: it is above every pane, it is
 * where the eye ends up, and `ShellView` is the only thing that knows where the panes end and what a
 * plugin has asked to keep clear (`state/reserved.ts`).
 *
 * It exists because that corner was the last thing a plugin could not have, and the agent's button
 * lives in it. "The chat cannot be a plugin" turned out to be, in the end, "a plugin cannot draw a
 * button there" — so this is the whole of what was in the way.
 *
 * Registration order is the drawing order, bottom first. Nothing rations it, and nothing should have
 * to: a column of floating circles is a toolbar that has escaped, and a product that grows one has a
 * different problem than an API can solve.
 */
export interface RegisteredCorner extends CornerButton {
    pluginId: string;
}

export const cornerButtons = shallowReactive<RegisteredCorner[]>([]);

/**
 * Adds a plugin's button to the corner, replacing one with the same plugin and id. Returns the function
 * that removes it again.
 */
export function registerCorner(pluginId: string, button: CornerButton): () => void {
    const registered: RegisteredCorner = { ...button, pluginId };
    // Re-registering the same id replaces rather than duplicates: a plugin that reloads its own
    // bundle in development would otherwise stack a button per reload.
    const at = cornerButtons.findIndex((entry) => entry.pluginId === pluginId && entry.id === button.id);
    if (at >= 0) {
        cornerButtons.splice(at, 1, registered);
    } else {
        cornerButtons.push(registered);
    }
    return () => {
        const index = cornerButtons.indexOf(registered);
        if (index >= 0) {
            cornerButtons.splice(index, 1);
        }
    };
}

/** Every button a plugin left behind, dropped when it is unloaded. */
export function releaseCornersOf(pluginId: string): void {
    for (let index = cornerButtons.length - 1; index >= 0; index -= 1) {
        if (cornerButtons[index]!.pluginId === pluginId) {
            cornerButtons.splice(index, 1);
        }
    }
}
