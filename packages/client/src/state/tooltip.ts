import { focusWasWalkedHere } from "@note/ui/lib/gesture";
import { ref, type Directive, type Ref } from "vue";

/**
 * The tooltip a **plugin** asks for (`UiApi.tooltip`, `data-tip`), and the shell state that draws it.
 *
 * Everything in the shell itself uses reka-ui's tooltip through `components/ui/tooltip`, which needs a
 * trigger element it can render around. A plugin's buttons are inside a shadow root that the shell
 * never sees, so there is nothing there to wrap — hence this: the plugin points at an element it
 * already has, the shell watches it and draws the same little black label above it, in the shell's own
 * DOM where it cannot be clipped by the plugin's scroll containers.
 *
 * The alternative was `title`, and a native tooltip in the middle of an application that has a designed
 * one looks exactly like what it is (ADR 0018).
 *
 * There are three ways in, all of them ending in the same label:
 *
 * - **`data-tip="…"` on any element anywhere** — {@link installTips}, one listener on the document that
 *   sees through shadow roots. This is the one to reach for; it is what `title` used to be;
 * - {@link vTooltip}, for a shell element a wrapper component would be awkward around;
 * - {@link attachTooltip}, the imperative one a plugin gets as `ctx.ui.tooltip` for elements it builds
 *   itself, and the one the other two are written in terms of.
 *
 * One at a time, module-scope, in the style of `state/picker.ts`: a second tooltip on screen is always
 * a bug, and a singleton cannot have one.
 *
 * A focus opens one only when the keyboard walked here (`@note/ui/lib/gesture`, ADR 0018). The focus
 * an overlay hands back to the control that opened it, on its way out, is not that.
 */

export type TooltipSide = "top" | "bottom" | "left" | "right";

export interface ActiveTooltip {
    label: string;
    /** The trigger's box in viewport coordinates, read when it was opened. */
    anchor: DOMRect;
    side: TooltipSide;
}

export const activeTooltip = ref<ActiveTooltip | undefined>(undefined);

/** The same delay `App.vue` gives reka's `TooltipProvider`, so both kinds appear at the same moment. */
const openDelay = 300;

let timer: ReturnType<typeof setTimeout> | undefined;
/** Which element the pending or open tooltip belongs to, so a stale timer cannot open somebody else's. */
let owner: HTMLElement | undefined;

/**
 * Draws `label` over `element` while the pointer is on it or it has keyboard focus. Returns the
 * detacher, which the caller owns: a button that is removed while its tooltip is open would otherwise
 * leave the label floating over nothing.
 *
 * `label` may be a ref, because the things being labelled are things like "Column 3" — the number
 * changes when a column is moved, and the tooltip should not have to be re-attached for that.
 */
export function attachTooltip(
    element: HTMLElement,
    label: string | Ref<string>,
    options: {
        side?: TooltipSide;
        /**
         * Whether a keyboard focus opens the tooltip **at once**, which is the default and is right
         * for a control Tab arrives at: one stop, one label, and you asked for it by tabbing there.
         *
         * It is wrong for a row in a list somebody is *walking through*. Arrowing down a tree is
         * travelling, not inspecting, and an instant tooltip on every row it passes flashes a label
         * over the row above at every keystroke. Those rows pass `false` and get the same delay the
         * pointer already gets, so pausing on one still shows a clipped title and walking past does
         * not — which is the rule ADR 0018 states for the pointer, applied to the other hand.
         */
        instantOnFocus?: boolean;
    } = {}
): () => void {
    const read = (): string => (typeof label === "string" ? label : label.value);
    const side = options.side ?? "top";
    const instantOnFocus = options.instantOnFocus ?? true;

    const open = (immediate: boolean): void => openTip(element, read, side, immediate);
    const close = (): void => closeTip(element);

    // Not for a finger: a touch has no hover, and the `pointerenter` a tap fires on its way to the click
    // would leave a label standing over whatever the tap opened.
    const onEnter = (event: PointerEvent): void => {
        if (event.pointerType !== "touch") {
            open(false);
        }
    };
    const onFocus = (event: FocusEvent): void => {
        // Focus the *keyboard walked here*, only. A tooltip popping up on the button you just clicked
        // is noise — you know what it does, you did it — and one that appears because a dialog gave
        // the focus back on its way out has nothing left that would ever close it. See `lib/gesture`.
        if (focusWasWalkedHere() && (event.target as HTMLElement).matches(":focus-visible")) {
            open(instantOnFocus);
        }
    };

    element.addEventListener("pointerenter", onEnter);
    element.addEventListener("pointerleave", close);
    // A press is an answer to the tooltip's question, so the label goes away rather than sitting over
    // whatever the press opened.
    element.addEventListener("pointerdown", close);
    element.addEventListener("focus", onFocus);
    element.addEventListener("blur", close);

    return () => {
        close();
        element.removeEventListener("pointerenter", onEnter);
        element.removeEventListener("pointerleave", close);
        element.removeEventListener("pointerdown", close);
        element.removeEventListener("focus", onFocus);
        element.removeEventListener("blur", close);
    };
}

function cancel(): void {
    if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
    }
}

/** Opens `element`'s label, after the usual pause unless the caller asks for it now. */
function openTip(element: HTMLElement, read: () => string, side: TooltipSide, immediate: boolean): void {
    cancel();
    owner = element;
    const show = (): void => {
        if (owner !== element || !element.isConnected) {
            return;
        }
        const text = read();
        if (text) {
            activeTooltip.value = { label: text, anchor: element.getBoundingClientRect(), side };
        }
    };
    if (immediate) {
        show();
    } else {
        timer = setTimeout(show, openDelay);
    }
}

/** Closes it, but only if it is still this element's — a stale leave must not shut somebody else's. */
function closeTip(element: HTMLElement): void {
    if (owner === element) {
        dismissTooltip();
    }
}

/** The nearest element on the event's path with a label of its own: a `data-tip` or a `title`. */
function tipped(event: Event): HTMLElement | undefined {
    for (const node of event.composedPath()) {
        if (node instanceof HTMLElement && (node.dataset.tip || node.title)) {
            return node;
        }
    }
    return undefined;
}

/** What a delegated tip says. */
function tipLabel(element: HTMLElement): string {
    return element.dataset.tip ?? "";
}

/** Where a delegated tip goes. */
function sideOf(element: HTMLElement): TooltipSide {
    return (element.dataset.tipSide as TooltipSide) ?? "top";
}

/** Holds one element's `title` at a time while the pointer is on it; see `borrow` below. */
function createTitleLoan(): { borrow(element: HTMLElement): void; giveBack(): void } {
    /** Whose `title` is currently being held, and what it said. Restored the moment the pointer moves. */
    let borrowed: { element: HTMLElement; title: string } | undefined;

    /**
     * Takes an element's `title` for as long as the pointer is on it, so the browser draws nothing.
     *
     * Not everything on screen is ours to write. A mirrored wiki page arrives as markup with `title`
     * attributes in it, and a bundled editor's toolbar has its own; both would otherwise put the
     * operating system's little yellow label in the middle of an application that has a designed one.
     * Holding the attribute rather than deleting it keeps the document as its author wrote it — a
     * screen reader is not hovering, and by the time the pointer leaves it is back.
     *
     * A frame is exempt: `title` there is the frame's *name*, not a tooltip, and no browser draws one.
     */
    const borrow = (element: HTMLElement): void => {
        if (!element.title || element instanceof HTMLIFrameElement) {
            return;
        }
        borrowed = { element, title: element.title };
        if (!element.dataset.tip) {
            element.dataset.tip = element.title;
            element.dataset.tipBorrowed = "";
        }
        element.removeAttribute("title");
    };

    const giveBack = (): void => {
        if (!borrowed) {
            return;
        }
        const { element, title } = borrowed;
        borrowed = undefined;
        element.setAttribute("title", title);
        if (element.dataset.tipBorrowed !== undefined) {
            delete element.dataset.tip;
            delete element.dataset.tipBorrowed;
        }
    };

    return { borrow, giveBack };
}

/** The delegated `focusin`: opens the tip of the labelled element focus was walked to by the keyboard. */
function openTipOnFocus(event: FocusEvent): void {
    const element = tipped(event);
    // As in `attachTooltip`: the keyboard has to have walked here. `:focus-visible` alone says yes
    // to the focus a closing dialog hands back to the button that opened it, which is a label with
    // no pointer to leave it and no blur coming (`lib/gesture`).
    if (element && focusWasWalkedHere() && element.matches(":focus-visible")) {
        openTip(element, () => tipLabel(element), sideOf(element), true);
    }
}

/** The delegated `focusout`: closes the tip of the labelled element focus left. */
function closeTipOnBlur(event: FocusEvent): void {
    const element = tipped(event);
    if (element) {
        closeTip(element);
    }
}

/**
 * `data-tip="Close"` on any element, anywhere in the product, shell or plugin (ADR 0018).
 *
 * One listener on the document, installed once by `App.vue`. It reads `event.composedPath()` rather
 * than `event.target`, which is the whole point: a pointer event that starts inside a plugin's shadow
 * root arrives here retargeted to the host element, and the path is the only thing that still knows
 * which button it was. Plugins therefore need no wiring at all — a `data-tip` attribute is a tooltip,
 * the same one the shell draws for itself, wherever it is written.
 *
 * `data-tip-side="right"` moves it, for the cases where above is the wrong place.
 *
 * A control labelled *only* by its tip still needs an `aria-label`: this draws a label for eyes, in the
 * shell's DOM, where the element it describes may be behind a shadow boundary that `aria-describedby`
 * cannot cross.
 */
export function installTips(): () => void {
    /** The element whose tip is open or pending *through delegation*, so a move away can close it. */
    let hovered: HTMLElement | undefined;

    const { borrow, giveBack } = createTitleLoan();

    /**
     * Which element the pointer is on, from `pointerover` **and** from `pointermove`.
     *
     * `pointerover` alone is the obvious binding and is not enough. It is an *enter* event: the browser
     * only sends one when it decides the pointer has crossed from one element into another, and there
     * are several ordinary ways for a plugin's button never to be the subject of one — a bar that is
     * revealed under a pointer already standing still over it, an element that moves under the pointer
     * rather than the other way round, and synthetic input, which dispatches moves without ever
     * computing the enter/leave transitions (`Input.dispatchMouseEvent` sends `pointermove` and no
     * `pointerover` at all, which is why no browser test could see this).
     *
     * `pointermove` has no such gap: while the pointer is on the element, it arrives. The early return
     * above makes the extra events free — the same element is the same tooltip, and the work is one
     * walk of `composedPath()` that stops at the first labelled node.
     */
    const onOver = (event: PointerEvent): void => {
        // A finger has no hover: see `onEnter` in the per-element binding above.
        if (event.pointerType === "touch") {
            return;
        }
        const element = tipped(event);
        if (element === hovered) {
            return;
        }
        if (hovered) {
            closeTip(hovered);
        }
        giveBack();
        hovered = element;
        if (element) {
            borrow(element);
            openTip(element, () => tipLabel(element), sideOf(element), false);
        }
    };

    // A press is an answer to the tooltip's question, so the label goes away rather than sitting over
    // whatever the press opened.
    const onDown = (): void => dismissTooltip();

    // Moving off the tipped element is a `pointerover` on whatever is under the pointer next — but
    // leaving the window is not, so the label would otherwise still be there on the way back.
    const onLeave = (): void => {
        if (hovered) {
            closeTip(hovered);
            hovered = undefined;
        }
        giveBack();
    };

    document.addEventListener("pointerover", onOver);
    document.addEventListener("pointermove", onOver);
    document.addEventListener("pointerdown", onDown, { capture: true });
    document.addEventListener("focusin", openTipOnFocus);
    document.addEventListener("focusout", closeTipOnBlur);
    document.documentElement.addEventListener("pointerleave", onLeave);

    return () => {
        document.removeEventListener("pointerover", onOver);
        document.removeEventListener("pointermove", onOver);
        document.removeEventListener("pointerdown", onDown, { capture: true });
        document.removeEventListener("focusin", openTipOnFocus);
        document.removeEventListener("focusout", closeTipOnBlur);
        document.documentElement.removeEventListener("pointerleave", onLeave);
        giveBack();
        hovered = undefined;
        dismissTooltip();
    };
}

/**
 * `v-tooltip="'Close'"` — {@link attachTooltip} as a directive, for the shell's own elements.
 *
 * Most of the shell uses `components/ui/tooltip`, which is reka's and is the one to reach for. This is
 * for the three places where a wrapper component is the wrong shape:
 *
 * - an element that is already somebody else's `as-child` trigger (a sidebar row is a context menu's),
 *   where a second one would have two components writing to the same element's props;
 * - an element mounted in a plugin's shadow root by an app of its own, which has no `TooltipProvider`
 *   above it to inject;
 * - a long list of small controls, where a component per item is a component per item.
 *
 * The look is the same either way — see `components/PluginTooltip.vue`.
 */
const attached = new WeakMap<HTMLElement, { label: Ref<string>; dispose: () => void }>();

export const vTooltip: Directive<HTMLElement, string | undefined> = {
    mounted(element, binding) {
        if (!binding.value) {
            return;
        }
        const label = ref(binding.value);
        attached.set(element, {
            label,
            dispose: attachTooltip(element, label, {
                side: binding.arg as TooltipSide,
                // `v-tooltip.delayed` — for a row in a list the keyboard walks through. See
                // `attachTooltip`'s `instantOnFocus`.
                instantOnFocus: !binding.modifiers.delayed
            })
        });
    },
    updated(element, binding) {
        const entry = attached.get(element);
        if (entry) {
            entry.label.value = binding.value ?? "";
        }
    },
    unmounted(element) {
        attached.get(element)?.dispose();
        attached.delete(element);
    }
};

/** Anything that moves what the tooltip is anchored to takes it away; it is re-opened by hovering. */
export function dismissTooltip(): void {
    cancel();
    owner = undefined;
    activeTooltip.value = undefined;
}
