/**
 * Walks from an element out through the shadow roots it sits in, to find what is mounted above it:
 * the view it belongs to and the containers it is inside.
 *
 * Pure DOM, shared by the plugin registry (`isAPage`) and the embed mounter
 * (`components/plugin/embed.ts`), which is why it is neither of theirs.
 */

/**
 * The view an element is inside, by walking out through the shadow roots to the nearest mount point
 * that declared one (`ContainerHost`, and every embed below it).
 *
 * The same walk as {@link containerChain} and for a related reason: an embed is mounted by a plugin
 * that has no idea which tab it is in, and the shell does — but only from where the element sits in
 * the page. What it buys is that a mail thread embedded in a folder's reading pane keeps its own view
 * state, under the tab's, and loses it when that tab closes.
 */
export function viewKeyOf(element: HTMLElement): string | undefined {
    let node: Node | null = element;
    while (node) {
        if (node instanceof ShadowRoot) {
            node = node.host;
            continue;
        }
        if (!(node instanceof HTMLElement)) {
            return undefined;
        }
        const key = node.dataset.noteViewKey;
        if (key) {
            return key;
        }
        const next: Node = node.parentElement ?? node.getRootNode();
        if (next === node) {
            return undefined;
        }
        node = next;
    }
    return undefined;
}

/**
 * The ids of every container already mounted between `element` and the top of the page.
 *
 * It walks the DOM rather than threading a depth counter through the plugin API because the chain
 * crosses boundaries a value cannot: each container instance is a separate Vue application inside its
 * own shadow root, mounted by whichever plugin asked for it. `data-note-container` — set by
 * `ContainerHost`, never by a plugin — is the only thing they all share, and hopping
 * `getRootNode().host` is what makes shadow roots walkable at all.
 */
export function containerChain(element: HTMLElement): string[] {
    const ids: string[] = [];
    let node: Node | null = element;
    while (node) {
        if (node instanceof ShadowRoot) {
            node = node.host;
            continue;
        }
        if (!(node instanceof HTMLElement)) {
            return ids;
        }
        const id = node.dataset.noteContainer;
        if (id) {
            ids.push(id);
        }
        // `getRootNode()` on a detached element returns that element, so the obvious loop never
        // terminates — and it freezes the tab rather than failing, because it never yields.
        const next: Node = node.parentElement ?? node.getRootNode();
        if (next === node) {
            return ids;
        }
        node = next;
    }
    return ids;
}
