import { containerIcon, resolveIcon } from "@/components/sidebar/icons";
import { containersById } from "@/state/containers";
import type { ContainerDrag } from "@note/protocol";
import { createApp, h } from "vue";

/**
 * What a container looks like while it is being carried: one small row, the sidebar's.
 *
 * A browser's default drag image is a picture of the element that was picked up, which is right for a
 * sidebar row and absurd for everything else that carries a container. A tab is a pill; a chat message
 * can be a paragraph and a screenshot; an embed in a document is a whole view of another container,
 * sometimes the height of the pane. Dragging one of those left a translucent copy of half the window
 * hanging off the pointer, hiding the very targets it was being dragged towards.
 *
 * So every container drag looks the same, whatever it was picked up from: the icon and the title, at
 * the size the sidebar draws them. **Except a block being reordered inside its own document**, where
 * the thing under the pointer is the paragraph itself and seeing it is the whole point of the gesture
 * — `origin: "block"`, and the editor keeps its own picture.
 *
 * The chip has to be in the document to be photographed, and only until the browser has taken the
 * picture — which it does synchronously at the end of `dragstart`, so the element is thrown away on
 * the next frame. Off to the left rather than hidden: `display: none` and `visibility: hidden`
 * photograph as nothing at all.
 */
export function applyDragImage(event: DragEvent, drag: ContainerDrag, label: string): void {
    if (!event.dataTransfer || drag.origin === "block") {
        return;
    }
    const container = drag.containerId ? containersById.get(drag.containerId) : undefined;
    const title = (label || container?.title || "Untitled").trim();

    const chip = document.createElement("div");
    chip.dataset.slot = "drag-chip";
    chip.className =
        "fixed top-0 left-[-10000px] z-50 flex h-8 max-w-56 items-center gap-2 rounded-md border " +
        "bg-popover px-2 text-sm text-popover-foreground shadow-md";
    // The theme is on `<html>`, and this is a child of `<body>`, so the tokens are inherited already.
    document.body.append(chip);

    const app = createApp({
        render: () => [
            h(container ? containerIcon(container) : resolveIcon(null), {
                class: "size-4 shrink-0 text-muted-foreground"
            }),
            h("span", { class: "truncate" }, title)
        ]
    });
    app.mount(chip);

    // Under the pointer rather than beside it: the cursor sits on the icon, where the row's icon is.
    event.dataTransfer.setDragImage(chip, 16, 16);

    requestAnimationFrame(() => {
        app.unmount();
        chip.remove();
    });
}
