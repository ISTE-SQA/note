import { batchLoader } from "@note/ui/lib/batch";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";

/**
 * The containers behind a page of search hits, fetched together (ADR 0059).
 *
 * A hit carries a title, a path and a snippet — enough for the shell's own row and not enough for a
 * chat's: a message is a **face, a person and a time**, and all three are in the message container's
 * config rather than in the hit. One `get` per row would be twenty round trips to put one list up, so
 * `batchLoader` collects everything the list asks for in a tick and asks once.
 *
 * One loader per panel, keyed by the context the shell built for that view. Not one per plugin: two
 * panels are two lists, and a `WeakMap` on the context lets the loader and everything it remembers go
 * when the view does.
 */
const loaders = new WeakMap<ContainerContext, (id: string) => Promise<Container | undefined>>();

export function containerLoader(ctx: ContainerContext): (id: string) => Promise<Container | undefined> {
    let load = loaders.get(ctx);
    if (!load) {
        load = batchLoader<Container>((ids) => ctx.containers.many(ids));
        loaders.set(ctx, load);
    }
    return load;
}

/**
 * The room a hit was said in, out of the ancestry the hit already carries.
 *
 * A reverse walk rather than `findLast`, which needs a newer lib target than this package builds
 * against. An upstream hit (ADR 0062) has a synthetic entry of the same type, which is deliberate:
 * the row wants a room's *name*, and where it is not a container here that is still the true answer.
 */
export function roomOfHit(hit: { path?: { id: string; title: string; type: string }[] }): string {
    const path = hit.path ?? [];
    for (let index = path.length - 1; index >= 0; index -= 1) {
        if (path[index]!.type === "rocketchat-channel") {
            return path[index]!.title;
        }
    }
    return "";
}
