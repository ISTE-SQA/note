import type { ContainerContext } from "@note/plugin-api";

/**
 * Whether this instance is drawn inside the folder's own reading pane (`MailList.vue`).
 *
 * The pane mounts a conversation with `ui.embed` into an element of its own, `.mail-reader-body`, and
 * the shell puts a mount point and a container host in between — each with a shadow root. So neither
 * `closest` nor a `:host` selector reaches it: this walks up and steps over every boundary it meets.
 *
 * What it decides is **navigation**. A view that is a tab moves the reader by opening something; the
 * reading pane moves them by changing what it is showing, and a plugin calling `ui.open` from inside
 * it would send them out to a tab they did not ask for. A mail embedded in somebody's *document* has
 * no reader around it either, so it navigates like a tab.
 */
export function inReadingPane(ctx: ContainerContext): boolean {
    let node: Node | null = ctx.root.host;
    while (node) {
        if (node instanceof Element && node.classList.contains("mail-reader-body")) {
            return true;
        }
        const parent: Node | null = node.parentNode;
        node = parent instanceof ShadowRoot ? parent.host : parent;
    }
    return false;
}
