import { activeDrag, isContainerDrag } from "@/state/drag";

/** What a pane or a tab strip can be handed: a tab being moved, or a container to open or file. */
export interface PanePayload {
    kind: "tab" | "container";
    id: string;
}

/**
 * What a drag is carrying, if a pane or a tab strip takes it: a tab from any strip, which *moves*, or
 * anything else naming a container, which opens as a tab of its own.
 *
 * The payload comes from the shell-wide ref rather than from `dataTransfer`, because `getData`
 * returns nothing during `dragover` — only the flavour is readable there, and the pane has to have
 * decided its zone long before it can read a payload.
 */
export function payloadOf(event: DragEvent): PanePayload | undefined {
    if (!isContainerDrag(event)) {
        return undefined;
    }
    const drag = activeDrag.value;
    if (drag?.origin === "tab" && drag.tabId) {
        return { kind: "tab", id: drag.tabId };
    }
    // Everything else needs a container to open. A tab with nothing behind it — the start page, the
    // agent before its first message — has already been answered above.
    return drag?.containerId ? { kind: "container", id: drag.containerId } : undefined;
}
