/**
 * **Opening a container is not always opening that container** (ADR 0087).
 *
 * Some container types are applications over their own subtree rather than folders of independently
 * interesting things: a RocketChat server, a mail account, a calendar. A message inside one of them
 * opened on its own is a message with no room around it, no history above it and nothing to reply
 * with — technically what was asked for, and not what anybody meant.
 *
 * So a type may **capture** what is beneath it (`openCapture` in the manifest). Opening anything in
 * that subtree opens the capturing container instead, and the thing that was actually asked for is
 * then handed to it as a {@link RevealTarget}. Capture and reveal are one mechanism: `reveal` already
 * means "show me this place inside you", and a capturing ancestor being asked to show a descendant is
 * the same sentence.
 *
 * This was a search-only rule until ADR 0087 (it was called `searchCapture`, and only the palette,
 * the start page and a container's `Ctrl+F` panel honoured it). It now applies to every *programmatic*
 * open — an embedded container clicked, a reference followed, a notification's action, `ui.open`, a
 * pasted `/c/:id` link. The two gestures it does **not** apply to are the ones where a person pointed
 * at a specific container and said "that one": the sidebar, and a container dragged into a pane.
 */
import type { ContainerContext } from "./context.js";

/**
 * The place a container was asked to show — the thing that was clicked on, handed to whatever
 * captured it.
 *
 * A {@link ContainerSearchHit} is one of these with a result row's extras on it, which is why a
 * `reveal` written for search keeps working unchanged: everything it reads was always here.
 */
export interface RevealTarget {
    /** What was actually asked for. The container being revealed *in*, for a place inside it. */
    containerId: string;
    /** The container type of {@link containerId} — what a view switches on to decide how to go there. */
    type: string;
    /**
     * What to call it. A container's own title for an ordinary open; for a place *inside* a container
     * it is whatever the provider calls that position ("Page 4"), or empty where it has no name.
     */
    title: string;
    /**
     * Where it sits, root first — the same ancestry a result row draws a breadcrumb from.
     *
     * This is how a capturing view finds the part of itself to go to: RocketChat's server walks it for
     * the nearest channel, the calendar for the nearest event. Populated by the server on a search hit
     * and by the shell's own walk on every other open, so a `reveal` may rely on it either way.
     *
     * Omitted for a place inside the container being revealed in, which is not anywhere else.
     */
    path?: { id: string; title: string; type: string }[];
    /**
     * Where inside the container this is — **opaque to the shell**, handed straight back.
     *
     * A character offset, a page number, a cell reference, a message id: the type that produced it is
     * the only thing that has to understand it.
     */
    locator?: unknown;
    /**
     * The words that were searched for, when this came from a search box.
     *
     * A {@link locator} says *where* and is written by the provider that found it; this says *what*
     * and is written by whoever typed it. They are needed in different places, and the second is what
     * the platform's own index leaves a type without: there is one `search_document` row per
     * container, so a hit on a table says "this table matched" and cannot say which cell — the words
     * are the only thing left to find it by.
     *
     * A type that can find them inside itself should (`reveal`), and every type may ignore them: the
     * index matches with stemming and prefixes, so the words are not always literally in the text they
     * found, and a reveal that cannot place them is a reveal that shows the container instead.
     */
    query?: string;
}

/** Mixed into {@link ContainerTypeImpl}: how this type takes somebody to a place inside itself. */
export interface ContainerNavigation {
    /**
     * Shows the place a target names, inside the instance mounted in the view being used.
     *
     * Called on the **mounted instance**, not on a fresh one — the shell keeps a registry of live
     * instances by view key for exactly this. So a document scrolls to the offset and selects it; it
     * does not open a second copy of itself to do so.
     *
     * Reached two ways, and they are the same call. From **inside**: a hit in this container's own
     * `Ctrl+F` panel (ADR 0059). From **outside**: this type declares `openCapture`, somebody opened
     * something beneath it, and the shell opened this instead and is now handing over what they asked
     * for (ADR 0087). A type that captures must implement this — capture without it opens the
     * application and shows nothing, having thrown away the container that was clicked on.
     *
     * Return `false` to say "I could not show that", and the shell falls back to opening the target's
     * own container in a tab — which is also what a type without this member gets. That fallback is
     * why the panel was useful before anybody implemented this, and why capture is safe to declare.
     */
    reveal?(ctx: ContainerContext, target: RevealTarget): boolean | void | Promise<boolean | void>;
}
