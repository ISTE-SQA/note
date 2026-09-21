import { canContain, isReferencable } from "@/state/container-types";
import { containersById, link as linkContainer, move as moveContainer } from "@/state/containers";
import { asOneGesture } from "@/state/undo";
import { wouldCreateCycle } from "@note/container-model";
import { permissionAtLeast } from "@note/protocol";

/**
 * What filing one container inside another would actually do (ADR 0012).
 *
 * **Two outcomes, and which one it is comes from the rules rather than from the gesture**: a
 * container the destination will hold is *moved* into it, and one it will not — a chat outside its
 * folder, a table outside a document — leaves a *link* instead, if its type allows one. `undefined`
 * means the drop would do nothing and should not be offered.
 *
 * It lives here rather than in the sidebar because the sidebar is no longer the only place a
 * container is filed: an open directory is a listing of a place, and dropping something into it means
 * what dropping it on that row means. Two copies of a rule this long is two answers to "why did that
 * drop turn into a link".
 *
 * `linkOnly` is the caller's answer to "did this drag come from the tree" — a tab or a block files a
 * **name** for the container and never the container itself.
 */
export function placeInside(
    parentId: string,
    dragged: string,
    linkOnly: boolean
): { parentId: string; link: boolean } | undefined {
    if (dragged === parentId) {
        return undefined;
    }
    const source = containersById.get(dragged);
    const parent = containersById.get(parentId);
    if (parent && !permissionAtLeast(parent.permission, "edit")) {
        return undefined;
    }
    if (linkOnly) {
        // The hierarchy is where things are filed; moving a section out of the document that gives it
        // its text, because it was dragged onto a folder, would be a different and much larger thing
        // than the gesture said. Reading the source is enough for this — it is `parent` that is being
        // written to — so the edit check above is the only one.
        return canContain(parent?.type, "link") ? { parentId, link: true } : undefined;
    }
    /*
     * **Two people's trees never exchange containers** (ADR 0116), so this is a link too.
     *
     * Ownership follows the tree: a container that crossed would have to change hands, and nothing in
     * the product changes who owns something. Dragging a page out of a folder somebody shared, into
     * your own sidebar, is answered with a second name for it — which is what you wanted anyway, and
     * leaves the page where its owner can still find it.
     *
     * Decided here rather than left to the server's refusal so the pointer says `copy` on the way
     * across, before the mouse comes up.
     */
    if (source && parent && source.ownerId !== parent.ownerId) {
        const alreadyALink = source.linkTo !== undefined && source.linkTo !== null;
        if (!alreadyALink && !isReferencable(source.type)) {
            return undefined;
        }
        return canContain(parent.type, "link") ? { parentId, link: true } : undefined;
    }
    if (source && !permissionAtLeast(source.permission, "edit")) {
        return undefined;
    }
    if (wouldCreateCycle(dragged, parentId, containersById)) {
        return undefined;
    }
    if (canContain(parent?.type, source?.type)) {
        return { parentId, link: false };
    }
    // Already a link: it goes where links go, which its own type answers rather than its target's.
    const linked = source?.linkTo !== undefined && source.linkTo !== null;
    if (!linked && !isReferencable(source?.type)) {
        return undefined;
    }
    return canContain(parent?.type, "link") ? { parentId, link: true } : undefined;
}

/** Carries out what {@link placeInside} decided: a move, or a link where a move is not allowed. */
export async function place(
    outcome: { parentId: string; link: boolean },
    dragged: string,
    index?: number
): Promise<void> {
    // **The toast is where the undo lives for a drag.** The row went somewhere else and took the
    // focus with it, so there is nothing left under the keystroke to press Ctrl-Z at.
    const title = containersById.get(dragged)?.title.trim() || "Untitled";
    await asOneGesture(
        outcome.link ? `Linked “${title}”` : `Moved “${title}”`,
        async () => {
            if (outcome.link) {
                // A link to a link is a shortcut to a shortcut, and it breaks the first time somebody
                // tidies the tree. The second name points at what the first one named.
                const source = containersById.get(dragged);
                await linkContainer(source?.linkTo ?? dragged, outcome.parentId, index);
                return;
            }
            await moveContainer(dragged, outcome.parentId, index);
        },
        { offer: true }
    );
}
