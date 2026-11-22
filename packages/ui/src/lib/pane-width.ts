import type { Ref } from "vue";

/**
 * Keeps `width` at the element's content width: read once now, then on every resize. Answers the
 * call that stops watching, for the view's dispose. No element, no watching — `width` is left as it
 * is, and the answer still has nothing to stop.
 *
 * The pane's own width, not the window's: a plugin's view is as often half a screen as all of it, and
 * a split inside it has to close when the pane is narrowed rather than when the browser is.
 */
export function observePaneWidth(element: HTMLElement | undefined, width: Ref<number>): () => void {
    const observer = new ResizeObserver((entries) => {
        width.value = entries[0]?.contentRect.width ?? 0;
    });
    if (element) {
        width.value = element.getBoundingClientRect().width;
        observer.observe(element);
    }
    return () => observer.disconnect();
}
