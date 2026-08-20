import type { RenderMode } from "@note/protocol";
import { defineAsyncComponent, type Component } from "vue";

/**
 * Container types the **platform itself** renders, as opposed to the ones a plugin provides.
 *
 * There are three, and the bar for a fourth is high. The agent's `chat` (Note.md §8) is a core
 * feature rather than a plugin because its tools are the platform's own API and its authority is the
 * user's whole ACL — the one thing no plugin may ever be handed (§2.4). A `workflow` (§8.2, ADR 0037)
 * clears the same bar for the same reason and not by analogy: its runner calls that same operation
 * registry as the person who owns the graph, so a workflow plugin would need the user's whole ACL to
 * do anything at all. A `document.section` (ADR 0011) is core because the platform *derives* the rows
 * itself, in `DocumentProjection`, with no browser: a type whose containers the server creates cannot
 * depend on a plugin being installed to be readable, or uninstalling the document plugin would take a
 * third of somebody's tree with it.
 *
 * Everything else that looks like a candidate is a plugin, and the way to prove it is that the
 * directory, document and file types all are.
 *
 * A core view is mounted **without a shadow root**. The isolation exists to protect the shell from
 * third-party CSS and third-party CSS from the shell; code that ships in this bundle is neither, and
 * putting it behind the boundary anyway would cost it the shell's own components for no benefit.
 */
const views: Record<string, () => Component> = {
    // Lazy, because the panel is not open on every session and the markdown renderer is not free.
    chat: () => defineAsyncComponent(() => import("@/components/agent/ChatContainerView.vue")),
    // Lazier still: the canvas pulls in vue-flow, which nobody who has not opened a workflow needs.
    workflow: () => defineAsyncComponent(() => import("@/components/workflow/WorkflowView.vue")),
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
