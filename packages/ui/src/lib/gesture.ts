/**
 * What the user did last, so a tooltip can tell being *asked for* from being *landed on*.
 *
 * A tooltip opens for two reasons: the pointer came to rest on a control, or the keyboard moved the
 * focus onto one. The second is where this is needed, because the focus does not only move when
 * somebody moves it. Every overlay in the product gives the focus back to the control that opened it
 * when it closes — a dialog, a menu, a popover — and to a tooltip that focus is indistinguishable
 * from a Tab. So closing the settings dialog put its label on screen and left it there: nothing was
 * hovering the button and nothing would blur it, so there was no event left that would take it away
 * again. The label sat over the sidebar until the next click somewhere else.
 *
 * The rule this exists to state: **a tooltip opens when the user asked for one.** Moving the pointer
 * onto a control asks; walking the focus onto it with Tab or an arrow asks. A key that is not a
 * navigation key, a press, and anything else that merely results in a control being focused, do not.
 *
 * It is deliberately a single global reading rather than something derived from the focus event: the
 * event says which element, never why, and the two tooltip implementations that need this answer
 * (reka's, through `components/ui/tooltip`, and the shell's own `data-tip`) see completely different
 * events. One tracker, one rule, both.
 */

/** Keys that move the focus, and are therefore a request for the next control's label. */
const navigationKeys = new Set([
    "Tab",
    "ArrowUp",
    "ArrowDown",
    "ArrowLeft",
    "ArrowRight",
    "Home",
    "End",
    "PageUp",
    "PageDown"
]);

export type Gesture = "hover" | "navigate" | "press" | "type";

/**
 * "hover" until the user does something, which is the reading that lets a page opened under a resting
 * pointer still label what is under it, while a focus that arrives on its own — the autofocused field
 * of a freshly loaded shell — draws nothing.
 */
let gesture: Gesture = "hover";

/** What the user did last. Coarse on purpose; the only question anyone asks of it is the one below. */
export function lastGesture(): Gesture {
    return gesture;
}

/**
 * May a tooltip open right now?
 *
 * Both readings that mean "asked for": the pointer exploring, and the focus being walked. A press is
 * not one of them — a tooltip over the button you just clicked answers a question you have already
 * answered yourself — and neither is any other key, which is what makes the Escape that closes a
 * dialog stop being a request for the label of whatever it hands the focus back to.
 */
export function tooltipMayOpen(): boolean {
    return gesture === "hover" || gesture === "navigate";
}

/**
 * Only a *focus* may open this one: the pointer is somewhere else entirely, and the question is
 * strictly whether the keyboard walked here.
 */
export function focusWasWalkedHere(): boolean {
    return gesture === "navigate";
}

if (typeof document !== "undefined") {
    // Capture, so a handler that stops propagation on its way up cannot make the shell forget what
    // the user just did, and passive because none of this is cancellable.
    const options = { capture: true, passive: true } as const;
    document.addEventListener("pointermove", () => (gesture = "hover"), options);
    document.addEventListener("pointerdown", () => (gesture = "press"), options);
    document.addEventListener(
        "keydown",
        (event) => (gesture = navigationKeys.has(event.key) ? "navigate" : "type"),
        options
    );
}
