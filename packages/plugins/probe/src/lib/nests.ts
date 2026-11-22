import type { ContainerContext } from "@note/plugin-api";

/**
 * The nest view mounted for one container context — a fixture's copy of the seam the real capturing
 * types use (ADR 0028).
 *
 * `ProbeNest.vue` could have been written without this: its whole answer is one piece of view state,
 * and a container type can write `ctx.view.ref(…)` directly whether or not anything has mounted. That
 * version was written first and was **worthless as a test**. The bug this fixture exists to catch is
 * an ordering one — `ContainerHost` registers a mounted instance *before* it mounts the plugin's
 * application, so a queued reveal that runs synchronously runs before the plugin's component has
 * published anything — and a reveal that reaches nothing but view state cannot notice.
 *
 * So the fixture reaches the component, exactly as mail and RocketChat do. With the reveal delayed by
 * a tick it finds a navigator; without, it finds nothing, answers `false`, and the shell opens the
 * hit in a tab of its own — which is a visible, assertable difference.
 */

export interface NestNavigator {
    /** Shows one of this nest's children. `false` when the view cannot. */
    show(containerId: string): boolean;
}

const navigators = new WeakMap<ContainerContext, NestNavigator>();

/**
 * Makes a view's navigator findable from its context; the returned function forgets it again
 * — unless another has taken its place since.
 */
export function registerNest(ctx: ContainerContext, navigator: NestNavigator): () => void {
    navigators.set(ctx, navigator);
    return () => {
        if (navigators.get(ctx) === navigator) {
            navigators.delete(ctx);
        }
    };
}

/** The navigator a view has registered, if it has. */
export function nestFor(ctx: ContainerContext): NestNavigator | undefined {
    return navigators.get(ctx);
}
