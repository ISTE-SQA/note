/**
 * The sidebar's empty space as a drop target: the top level of the tree, and the end of the favourites.
 */

/**
 * Whether the pointer is over *this* level rather than over one of its rows or inside one of them.
 *
 * Drag events bubble, so a drop that a row has already dealt with — moved into it, ordered before it
 * — arrives here too, and this is what stops the same gesture from being carried out twice with two
 * different meanings, the second one silently winning.
 *
 * A row's *children* are the other half of that. They are not rows, so the row test alone let a drag
 * over the indented gutter beside a nested child — a strip that is there at every level — read as
 * "the empty space of the tree", and the drop moved the container to the top level from six levels
 * down. `ContainerRow` handles that strip itself, at the level it is drawn; here it is somebody
 * else's business.
 */
export function overEmptySpace(event: DragEvent): boolean {
    if (!(event.target instanceof Element)) {
        return true;
    }
    return (
        event.target.closest("[data-slot=container-row]") === null &&
        // The line an open level draws in place of its children belongs to *that* level, not to the
        // top one. It used to be a box (`container-children`) nested inside the row; flattening the
        // tree made it a row of its own, and this guard went on naming the box — so the tree claimed
        // it, and a container dropped on an empty folder was moved to the top level instead. Both
        // handlers ran, which is why it showed up as a flake rather than as a straight failure.
        event.target.closest("[data-slot=container-placeholder]") === null &&
        // The strip above the rows pinned at the top (`sticky.ts`) covers rows scrolling beneath it:
        // a drop there is on nothing anybody can see, so it is not the top level's either.
        event.target.closest("[data-slot=sidebar-pinned]") === null
    );
}
