import type { ChildPage } from "@note/ui/container-list";
import type { ContainerContext } from "@note/plugin-api";
import type { ChildrenSort, Container, SortDirection } from "@note/protocol";

/** One request per page. The server's maximum: the cost of a listing is round trips, not rows. */
export const pageSize = 500;

/**
 * Every child of a directory, in tree order.
 *
 * The paging loop is not optional even for a plugin this small: `children` is a cursor API because
 * a mail folder can have ten thousand children, and a directory that silently showed the first page
 * would be wrong in exactly the case where it matters. The view and `toText` share this function so
 * the text projection and the screen can never disagree about what the directory contains.
 */
export async function loadChildren(ctx: ContainerContext): Promise<Container[]> {
    const items: Container[] = [];
    let after: string | undefined;
    do {
        const page = await ctx.containers.children(ctx.containerId, { after, limit: pageSize });
        items.push(...page.items);
        after = page.nextCursor ?? undefined;
    } while (after);
    return items;
}

/**
 * One page of a directory's children, and where the next one starts.
 *
 * The **view** reads this rather than {@link loadChildren}, because a pane must not wait for the whole
 * of a directory before it can draw any of it: eight thousand children were seventeen round trips
 * before the first row appeared. `toText` still takes all of them in one go, which is right — a text
 * projection that stopped at the first five hundred would be a listing that quietly lies.
 *
 * `query` is passed to the server rather than applied to the answer, which is the only way a search
 * box over a paged listing can mean "this directory" instead of "the part of it I have fetched".
 *
 * `onUpdate` says the view can draw twice (ADR 0173): a desktop app then answers this page out of the
 * rows it is holding, and calls back when the platform's own listing differs. A folder on a slow
 * connection opens at the speed of the disk instead of the network.
 */
export async function loadChildPage(
    ctx: ContainerContext,
    options: {
        after?: string | undefined;
        query?: string | undefined;
        sort?: ChildrenSort | undefined;
        dir?: SortDirection | undefined;
        onUpdate?: (() => void) | undefined;
    } = {}
): Promise<ChildPage> {
    const page = await ctx.containers.children(ctx.containerId, {
        limit: pageSize,
        ...(options.after ? { after: options.after } : {}),
        ...(options.query ? { query: options.query } : {}),
        ...(options.onUpdate ? { onUpdate: options.onUpdate } : {}),
        // Left off for the tree's own order, so the ordinary listing asks the same URL it always has.
        // The desktop answers this from rows now (ADR 0135); what still turns on the URL is the
        // fallback for a level its copy has not seen to its end.
        ...(options.sort && options.sort !== "tree" ? { sort: options.sort } : {}),
        ...(options.dir && options.dir !== "asc" ? { dir: options.dir } : {})
    });
    return { items: page.items, next: page.nextCursor ?? undefined };
}

/**
 * Creates a directory inside this one. Failure is reported through the platform's toast and reduced
 * to `undefined` rather than thrown, because both callers — the view's button and the container
 * action — want the same message and neither has anywhere better to put an exception.
 */
export async function createChildDirectory(ctx: ContainerContext): Promise<Container | undefined> {
    try {
        return await ctx.containers.create({
            type: "directory",
            parentId: ctx.containerId,
            title: "New directory"
        });
    } catch (error) {
        ctx.log.warn("could not create a directory", { error: String(error) });
        ctx.ui.toast("Could not create the directory", { kind: "error" });
        return undefined;
    }
}
