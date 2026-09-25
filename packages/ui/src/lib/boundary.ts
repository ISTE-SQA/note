/**
 * The box a plugin's popups have to stay inside: the plugin root of the pane they were opened in.
 *
 * Every full-mode plugin host is `isolate` (`ContainerHost`), so whatever the plugin draws — its
 * popovers included, which reka portals into the plugin's own root (ADR 0026) — is layered *inside*
 * that pane and nowhere else. floating-ui only knows the window, though, and with a second pane open
 * to the right it happily shifted a card past the pane's edge, where it was painted **under** the
 * neighbouring pane's content: half an event card showing through a document (reported 2026-09-26).
 * Given this as the collision boundary, flip and shift keep the card where it can actually be seen.
 *
 * The *outermost* plugin root, not the nearest: an embed has a root of its own (and a `ConfigProvider`
 * portalling into it), but it is not isolated and is often a few lines tall — a date picker clamped
 * to a table embedded in a page would have nowhere to go. The pane's root is the one that clips.
 *
 * `undefined` outside a plugin (the portal target is not an element), which leaves reka's default:
 * the window.
 */
export function paneBoundary(start: unknown): HTMLElement | undefined {
    if (!(start instanceof HTMLElement)) {
        return undefined;
    }
    let found: HTMLElement | undefined;
    let node: Node | null = start;
    while (node) {
        const root: Element | null = node instanceof Element ? node.closest(".note-plugin-root") : null;
        if (root instanceof HTMLElement) {
            found = root;
        }
        const scope: Node = (root ?? node).getRootNode();
        node = scope instanceof ShadowRoot ? scope.host : null;
    }
    return found;
}
