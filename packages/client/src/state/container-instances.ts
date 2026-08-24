import type { ContainerContext, ContainerTypeImpl } from "@note/plugin-api";
import { shallowReactive } from "vue";

/**
 * The live plugin instances, by view key (ADR 0059).
 *
 * This is the first thing in the shell that holds a reference to a *mounted* plugin instance, and it
 * exists for one sentence in ADR 0059: **`reveal` is called on the mounted instance in that view, not
 * on a fresh one.** A document asked to show the eleventh match of a word has to scroll the editor
 * that is on screen; building a second context to ask would be asking a copy that nobody is looking at.
 *
 * The search panel is the only reader so far, and it needs two things from an entry — the `ctx` to
 * hand to a provider, and the `impl` to ask whether there is one.
 *
 * **An entry must not outlive its instance.** `ContainerHost` releases it in `teardown`, which runs on
 * unmount, on a plugin failure and on every remount; a leaked entry holds a whole Vue application and
 * a CRDT subscription alive after the tab that owned them is gone.
 */

export interface ContainerInstance {
    readonly viewKey: string;
    /** Resolved — a link's target, the thing actually mounted, not the id the tab was opened with. */
    readonly containerId: string;
    readonly type: string;
    readonly ctx: ContainerContext;
    readonly impl: ContainerTypeImpl;
}

/**
 * Reactive in the map, so a panel that asked before its container finished mounting re-evaluates when
 * it does. Shallow: the values hold a plugin's own context and must be handed back as they were
 * registered, not as a proxy of it.
 */
const instances = shallowReactive(new Map<string, ContainerInstance>());

/** Registers a mounted instance and hands back the release. */
export function registerContainerInstance(instance: ContainerInstance): () => void {
    instances.set(instance.viewKey, instance);
    return () => {
        // Only if it is still ours: a remount registers the new instance before the old one's
        // deferred teardown runs, and a release that did not check would delete the live entry.
        if (instances.get(instance.viewKey) === instance) {
            instances.delete(instance.viewKey);
        }
    };
}

/** What is mounted in this view, or nothing — an embed, a tab that has not finished, a failed plugin. */
export function containerInstance(viewKey: string | undefined): ContainerInstance | undefined {
    return viewKey ? instances.get(viewKey) : undefined;
}

/** For tests, and for anything that wants to assert this does not grow without bound. */
export function containerInstanceCount(): number {
    return instances.size;
}
