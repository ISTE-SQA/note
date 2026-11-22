import type { ContainerContext, SearchScope } from "@note/plugin-api";

/**
 * The chat view mounted for one container context, so that a search hit can be shown *in the client*
 * (ADR 0028).
 *
 * A mirrored message opened on its own is a message with no room around it, no history above it and
 * no composer below it. What knows how to show one is the RocketChat client — the room list, the
 * conversation, the scroll position — so `rocketchat-server` captures its subtree's search results and
 * this is how the container type reaches the view that has to do the showing.
 *
 * Keyed on the `ContainerContext`, the same as the document plugin's `lib/editors.ts` and the file
 * plugin's `lib/readers.ts`: the shell builds exactly one per mounted instance and hands the same
 * object to the component as a prop and to the type's methods as an argument.
 *
 * **Exactly one registrar per context.** `ChatView` mounts `Conversation` with its own `ctx`, so both
 * would otherwise write the same key. `Conversation` registers only when it *is* the container's view
 * — when it was given no `roomId` — and `ChatView` always does.
 */

export interface ChatNavigator {
    /**
     * Selects `roomId`, and scrolls to `messageId` when there is one.
     *
     * Both halves are optional in different ways, because a search finds both kinds of thing. A hit on
     * a **room** has a room and no message: selecting it is the whole of what showing it means. A hit
     * on a **message** has both. A view with no room list — a channel opened on its own — ignores the
     * room and scrolls, because it is already in the only room there is.
     *
     * `false` when it cannot: a message paged out of what the mirror holds, or a room that has gone.
     * The shell then falls back to opening the container in a tab, which is what happened before any
     * of this existed and is still a reasonable answer.
     */
    reveal(roomId: string | undefined, messageId: string | undefined): Promise<boolean>;
    /**
     * Which containers a search in this view should ask about, nearest first (ADR 0059).
     *
     * Answered by the **view** rather than by the container type, for the same reason `reveal` is: the
     * room on screen is this component's state, and so is the room's name — the type has a container
     * id and would have to fetch a title to head a section with it.
     *
     * The room first and then the server, both with their upstream asked, because a room's upstream
     * search is one request that returns the whole page while the server's fans out over a dozen
     * rooms and takes ten hits from each (`service/main.ts`). Preferring the open room is therefore
     * not only the right order, it is the deeper answer.
     */
    scopes?(): SearchScope[];
}

const navigators = new WeakMap<ContainerContext, ChatNavigator>();

/**
 * Makes a view's navigator findable from its context; the returned function forgets it again
 * — unless another has taken its place since.
 */
export function registerNavigator(ctx: ContainerContext, navigator: ChatNavigator): () => void {
    navigators.set(ctx, navigator);
    return () => {
        if (navigators.get(ctx) === navigator) {
            navigators.delete(ctx);
        }
    };
}

/** The navigator a view has registered, if it has. */
export function navigatorFor(ctx: ContainerContext): ChatNavigator | undefined {
    return navigators.get(ctx);
}
