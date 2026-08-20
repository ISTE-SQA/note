import type { RenderMode } from "@note/protocol";
import { defineAsyncComponent, type Component } from "vue";

/**
 * Container types the **platform itself** renders, as opposed to the ones a plugin provides.
 *
 * The list used to have three entries and an argument for each; it is being emptied (ADR 0052),
 * because the argument was wrong. It ran: a workflow's runner calls the operation registry as the
 * person who owns the graph, which is the user's whole ACL, and §2.4 says no plugin may ever be
 * handed that — therefore the canvas belongs in the shell. The second half does not follow from the
 * first. The *runner* is the platform's and stays there; the **picture** of it acts as the signed-in
 * user, which is what §2.4.3 says a plugin frontend does anyway. `workflow` left first, and `chat`
 * follows it for the same reason.
 *
 * What is left is `document.section` (ADR 0011), and it is here on a different argument that does
 * hold: the platform *derives* those rows itself, in `DocumentProjection`, with no browser. A type
 * whose containers the server creates cannot depend on a bundle being installed to be readable, or
 * uninstalling the document plugin would take a third of somebody's tree with it.
 *
 * A core view is mounted **without a shadow root**. The isolation exists to protect the shell from
 * third-party CSS and third-party CSS from the shell; code that ships in this bundle is neither, and
 * putting it behind the boundary anyway would cost it the shell's own components for no benefit.
 */
const views: Record<string, () => Component> = {
    // Lazy, because the panel is not open on every session and the markdown renderer is not free.
    chat: () => defineAsyncComponent(() => import("@/components/agent/ChatContainerView.vue")),
    "document.section": () => defineAsyncComponent(() => import("@/components/section/SectionView.vue"))
};

const cache = new Map<string, Component>();

/** The component for a core container type, or undefined if this type belongs to a plugin. */
export function coreViewFor(type: string | undefined, mode: RenderMode): Component | undefined {
    if (!type || mode === "sidebar") {
        return undefined;
    }
    const factory = views[type];
    if (!factory) {
        return undefined;
    }
    let view = cache.get(type);
    if (!view) {
        view = factory();
        cache.set(type, view);
    }
    return view;
}

/** Whether the platform renders this type itself. Read by the host before it looks for a plugin. */
export function isCoreType(type: string | undefined): boolean {
    return type !== undefined && type in views;
}
