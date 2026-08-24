/**
 * A rectangle standing in for an element, so a popover can be anchored to a place rather than a node.
 *
 * `PopoverAnchor`, `DropdownMenuTrigger` and the rest normally *are* the thing they position against,
 * which is right when the popup belongs to a button. It is not the arrangement several panels in this
 * product have: a context menu opens at the pointer, and a person card is drawn once by the
 * conversation from the rectangle of whichever name in whichever row was clicked. In both, the element
 * to anchor to either does not exist or is not reachable from where the popup is rendered — but a
 * rectangle in viewport coordinates is, and it is already being passed down.
 *
 * floating-ui accepts one directly: a reference only has to answer `getBoundingClientRect`. That is
 * enough for flip, shift and the whole collision pass, so a point-anchored menu gets the same
 * behaviour as a button-anchored one instead of the hand-rolled clamp it used to get.
 *
 * The rect is read on every reposition rather than captured once, so a caller holding a `ref` can move
 * the anchor and the popup follows.
 */
export interface AnchorRect {
    x: number;
    y: number;
    width?: number;
    height?: number;
}

/** A floating-ui virtual element for `reference` on any reka anchor. */
export function anchorAt(rect: () => AnchorRect): { getBoundingClientRect: () => DOMRect } {
    return {
        getBoundingClientRect(): DOMRect {
            const { x, y, width = 0, height = 0 } = rect();
            return new DOMRect(x, y, width, height);
        }
    };
}
