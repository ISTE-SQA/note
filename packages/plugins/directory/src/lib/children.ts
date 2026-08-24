import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";

/** One request per page; the sidebar uses the same cap, and it is well below the server's limit. */
const pageSize = 200;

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
