import { ref, type Directive, type Ref } from "vue";

/**
 * The tooltip a **plugin** asks for (`UiApi.tooltip`), and the shell state that draws it.
 *
 * Everything in the shell itself uses reka-ui's tooltip through `components/ui/tooltip`, which needs a
 * trigger element it can render around. A plugin's buttons are inside a shadow root that the shell
 * never sees, so there is nothing there to wrap — hence this: the plugin hands over an element it
 * already has, the shell watches it and draws the same little black label above it, in the shell's own
 * DOM where it cannot be clipped by the plugin's scroll containers.
 *
 * The alternative was `title`, which is what the table plugin used to do, and a native tooltip in the
 * middle of an application that has a designed one looks exactly like what it is.
 *
 * One at a time, module-scope, in the style of `state/picker.ts`: a second tooltip on screen is always
 * a bug, and a singleton cannot have one.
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
    options: { side?: TooltipSide } = {}
): () => void {
    const read = (): string => (typeof label === "string" ? label : label.value);
    const side = options.side ?? "top";

    const open = (immediate: boolean): void => {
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
    };

    const close = (): void => {
        if (owner === element) {
            cancel();
            owner = undefined;
            activeTooltip.value = undefined;
        }
    };

    const onEnter = (): void => open(false);
    const onFocus = (event: FocusEvent): void => {
        // Keyboard focus only. A tooltip popping up on the button you just *clicked* is noise: you know
        // what it does, you did it.
        if ((event.target as HTMLElement).matches(":focus-visible")) {
            open(true);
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
        attached.set(element, { label, dispose: attachTooltip(element, label, { side: binding.arg as TooltipSide }) });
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
