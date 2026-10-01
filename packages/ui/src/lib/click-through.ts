/**
 * A finger that closes a panel does not also tap what was under it.
 *
 * A menu or a sheet is dismissed on the **pointerdown** outside it — that is reka's
 * `DismissableLayer`, and it is right: the panel should go the moment the finger lands. But a tap is a
 * pointerdown *and then* a `click`, and the browser fires the `click` on the finger's way up, a
 * hundred-odd milliseconds later, at whatever is under it **by then**. The panel has gone, so that is
 * the row, the button or the room that was dimmed behind it. Tapping the dark area above the tree's
 * row menu to close it opened the row it happened to be over, in every run that was measured.
 *
 * A mouse does not have this problem in any way anybody notices, because a click outside a pointer
 * menu is a click on a thing the person could see and was aiming at; closing the menu and doing the
 * thing is what a desktop is expected to do. A panel across a phone is different: it dims what is
 * behind it, and a tap on the dimmed part means "go away" and nothing else. So this is for touch.
 *
 * What it does is the smallest thing that answers it: after a touch dismissal, the **one** click that
 * follows within {@link WINDOW_MS} is cancelled in the capture phase, before anything under the finger
 * sees it. A second tap is an ordinary tap.
 */

/**
 * How long after the pointerdown the click it produces can still arrive. A tap's click comes when the
 * finger lifts — well inside this for a tap, and a finger held longer than this was not a tap on the
 * dim anyway. Past it the guard removes itself, so a later, deliberate tap is never eaten.
 */
const WINDOW_MS = 600;

/**
 * Pass as the `pointer-down-outside` handler of a menu's content or a sheet's `DialogContent`. It
 * takes reka's event as it comes, whose `detail.originalEvent` is the pointer event that dismissed it.
 */
export function noClickThrough(event: { detail?: { originalEvent?: Event } }): void {
    const original = event.detail?.originalEvent;
    if (!(original instanceof PointerEvent) || original.pointerType !== "touch") {
        return;
    }
    swallowNextClick();
}

/**
 * Cancels the **one** click that arrives within {@link WINDOW_MS}, before anything under the pointer
 * sees it — the half of {@link noClickThrough} that does not depend on reka having noticed the tap.
 * `sheet-dim.ts` calls it for a tap on a panel's dim, which reka no longer counts as outside the menu.
 */
export function swallowNextClick(): void {
    let done = false;
    const swallow = (click: MouseEvent): void => {
        click.preventDefault();
        click.stopImmediatePropagation();
        release();
    };
    const release = (): void => {
        if (!done) {
            done = true;
            globalThis.removeEventListener("click", swallow, true);
        }
    };
    // On the window and in the capture phase, so it is the first listener in the document to see the
    // click — before the shell's own handlers and before anything in a plugin's shadow root, whose
    // events are composed and pass through here on the way down.
    globalThis.addEventListener("click", swallow, true);
    setTimeout(release, WINDOW_MS);
}
