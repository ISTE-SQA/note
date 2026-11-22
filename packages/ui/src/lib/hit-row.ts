import { batchLoader } from "./batch.js";
import type { Container } from "@note/protocol";
import { shallowRef, watch, type ShallowRef } from "vue";

/**
 * What a search-hit row is handed to fetch with: the part of a plugin's `HitRowContext` it reads.
 * Stated structurally so this package does not depend on `@note/plugin-api`.
 */
export interface HitRowContainers {
    containers: { many(ids: readonly string[]): Promise<Map<string, Container>> };
}

/** The part of a `ContainerSearchHit` that says which container the row is about. */
export interface HitRowTarget {
    containerId: string;
    type: string;
}

/**
 * The containers behind a page of search hits, fetched together (ADR 0059).
 *
 * A hit carries a title, a path and a snippet, and a plugin's own row draws what is in none of them —
 * who sent a mail, who said a message, when an appointment is — out of the container's config. One
 * `get` per row would be twenty round trips to put one list up; `batchLoader` collects a tick's worth
 * and asks once.
 *
 * One loader per panel, keyed by the context the shell built for that view. Not one per plugin: two
 * panels are two lists, and a `WeakMap` on the context lets the loader and everything it remembers go
 * when the view does.
 */
const loaders = new WeakMap<HitRowContainers, (id: string) => Promise<Container | undefined>>();

/** One batching loader per hit-row context, so a page of rows asks for its containers in one request. */
export function containerLoader(ctx: HitRowContainers): (id: string) => Promise<Container | undefined> {
    let load = loaders.get(ctx);
    if (!load) {
        load = batchLoader<Container>((ids) => ctx.containers.many(ids));
        loaders.set(ctx, load);
    }
    return load;
}

/**
 * The container a search-hit row is about, through {@link containerLoader}: `undefined` until it
 * arrives, again whenever the hit names another container, and for an answer that came back for a
 * container the row no longer shows.
 *
 * With `type`, only a hit of that type is fetched and only a container of that type is kept. An
 * upstream hit (ADR 0062) names the *searched* container, because what it found has never been
 * mirrored and has no id here, and asking for it would be asking about the account or the server.
 */
export function useHitContainer(
    hit: () => HitRowTarget,
    ctx: () => HitRowContainers,
    type?: string
): ShallowRef<Container | undefined> {
    const container = shallowRef<Container>();
    watch(
        () => hit().containerId,
        (id) => {
            container.value = undefined;
            if (id && (type === undefined || hit().type === type)) {
                void containerLoader(ctx())(id).then((found) => {
                    if (hit().containerId === id && (type === undefined || found?.type === type)) {
                        container.value = found;
                    }
                });
            }
        },
        { immediate: true }
    );
    return container;
}
