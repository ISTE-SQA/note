import type { ContainerContext, ContainerTypeImpl } from "@note/plugin-api";
import { nextTick, shallowReactive } from "vue";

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

/**
 * Reveals waiting for a container that has not mounted yet, **by container id**.
 *
 * Capture (ADR 0087) opens a container and then asks it to show a descendant, and those are not
 * simultaneous: the tab appears, the plugin's bundle may still be loading, and the request has to
 * survive the gap.
 *
 * Keyed on the container rather than on the view, and that is the whole of what makes it work. The
 * caller does not know which view it will land in — `openContainer` may have to create a workspace
 * first, and until that has happened `activeTabId` is `undefined`, so a caller reading it straight
 * afterwards addressed a view that did not exist yet and the reveal was silently dropped. What the
 * caller *does* know is what it asked to be opened.
 *
 * One request per container: a person clicking two hits in the same client means the second one.
 */
const pending = new Map<string, (instance: ContainerInstance) => void>();

/**
 * Whether this instance is a container **embedded inside another view**, rather than the view itself.
 *
 * A tab's key is `tab:<id>`; `UiApi.embed` nests one under it as `<hostKey>/<containerId>`
 * (`nestedViewKey`), so the slash is the whole test.
 *
 * It matters for one thing, and that thing is what {@link whenContainerShown} is for: capture opens a
 * container **in a tab** and then asks it to show a descendant, and an embed of the same container
 * elsewhere is not that tab. A calendar embedded in a document, whose agenda row was clicked, is
 * registered here under the document's key — so the reveal that was meant to fill the new tab went to
 * the agenda in the margin instead, which then scrolled a page nobody had asked it to scroll while
 * the tab that had just opened sat on today.
 */
function isEmbedded(instance: ContainerInstance): boolean {
    return instance.viewKey.includes("/");
}

/**
 * Runs `show` against an instance of `containerId`, now or as soon as one mounts.
 *
 * Returns the cancellation, for a caller that stops caring. A request nobody cancels is replaced by
 * the next one for the same container; it is never timed out, because the honest end of "waiting for
 * this to finish opening" is the tab going away, and nothing here can tell that from slowness.
 */
export function whenContainerShown(containerId: string, show: (instance: ContainerInstance) => void): () => void {
    for (const instance of instances.values()) {
        if (instance.containerId === containerId && !isEmbedded(instance)) {
            show(instance);
            return () => undefined;
        }
    }
    pending.set(containerId, show);
    return () => {
        if (pending.get(containerId) === show) {
            pending.delete(containerId);
        }
    };
}

/** Registers a mounted instance and hands back the release. */
export function registerContainerInstance(instance: ContainerInstance): () => void {
    instances.set(instance.viewKey, instance);
    const waiting = isEmbedded(instance) ? undefined : pending.get(instance.containerId);
    if (waiting) {
        pending.delete(instance.containerId);
        /**
         * **On the next tick, not now.**
         *
         * `ContainerHost` registers here *before* it mounts the plugin's application, deliberately, so
         * that a plugin's own `setup` can ask what is open. The consequence is that at this moment the
         * plugin has not run yet — its component has registered nothing, and anything `reveal` needs
         * to reach does not exist. Called synchronously, a queued reveal therefore always failed on
         * the first try: the RocketChat client opened with no room selected, because its view had not
         * yet registered the navigator that selects one.
         *
         * A tick is enough. `mount` is synchronous through a plugin's `setup`, so by the time this
         * runs the component has published whatever it publishes.
         */
        void nextTick(() => waiting(instance));
    }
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

/** For tests: how many reveals are still waiting for a view to mount. */
export function pendingRevealCount(): number {
    return pending.size;
}
