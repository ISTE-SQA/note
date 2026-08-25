import { batchLoader } from "@note/ui/lib/batch";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";

/**
 * The containers behind a page of search hits, fetched together (ADR 0059).
 *
 * A hit carries a title, a path and a snippet — the subject, the mailbox and the words that matched —
 * and not the two things every mail client puts first: **who it is from, and when**. Those are in the
 * message container's config, so the row has to read the container; one `get` per row would be twenty
 * round trips to put one list up, and `batchLoader` collects a tick's worth and asks once.
 *
 * One loader per panel, keyed by the context the shell built for that view, so the loader and
 * everything it remembers go when the view does.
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
 * The mailbox a hit is in, out of the ancestry it already carries.
 *
 * A reverse walk rather than `findLast`, which needs a newer lib target than this package builds
 * against. An upstream hit (ADR 0062) has a synthetic entry of the same type, which is deliberate: the
 * row wants the mailbox's *name*, and where it is not a container here that is still the true answer.
 */
export function folderOfHit(hit: { path?: { id: string; title: string; type: string }[] }): string {
    const path = hit.path ?? [];
    for (let index = path.length - 1; index >= 0; index -= 1) {
        if (path[index]!.type === "mail-folder") {
            return path[index]!.title;
        }
    }
    return "";
}
