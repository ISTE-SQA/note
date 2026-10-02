import { mobileScreen } from "@/state/mobile";
import { keyboardTracker } from "@/lib/keyboard-tracker";
import { KEYBOARD_TARGET_EVENT, type KeyboardTarget } from "@note/editor-document/keyboard";
import { computed, ref, shallowRef, watch, type ComputedRef, type Ref, type ShallowRef } from "vue";

/**
 * **Whether the phone's on-screen keyboard is up**, which no browser says outright.
 *
 * `navigator.virtualKeyboard` exists in Chromium only, and only reports anything once the page opts
 * into drawing under the keyboard — which this shell does not, because `interactive-widget=
 * resizes-content` (index.html) and the Android app's `adjustResize` already shrink the page to the
 * room above it. So it is read off its effect: the visual viewport is well short of the tallest it has
 * been at this width, **and** something that takes text has the focus. Either alone is wrong — a
 * collapsing address bar shortens the viewport by ~56px with nothing focused, and a narrow desktop
 * window has a focused editor and no keyboard at all.
 *
 * The shell uses it to put the bottom bar away while typing: five places to navigate to are the last
 * thing wanted over a keyboard that already takes half the screen. In its place goes the toolbar for
 * the editor being typed into (`MobileKeyboardBar.vue`).
 */
export const keyboardOpen: Ref<boolean> = ref(false);

/** How much of the screen the keyboard took the last time it was up, which is what a panel takes. */
export const keyboardHeight: Ref<number> = ref(0);

/** The viewport's height now, for sizing a panel that has to share it with the keyboard. */
export const viewportHeight: Ref<number> = ref(typeof window === "undefined" ? 0 : window.innerHeight);

/**
 * **The editor the toolbar works on**: the last one to offer itself (`keyboard-tools.ts` in
 * `@note/editor-document`), which is the last one that took the focus on the phone.
 */
export const keyboardTarget: ShallowRef<KeyboardTarget | undefined> = shallowRef();

/** Whether that editor has the focus — the keyboard is up for *it*, not for a search field. */
export const editorFocused: Ref<boolean> = ref(false);

export type KeyboardPanel = "emoji" | "mention" | "embed" | "table" | "time";

/**
 * A panel in the keyboard's place: the keyboard is put away, and the panel takes exactly the room it
 * had, so the text being written does not move. It goes when the editor has the keyboard again.
 */
export const keyboardPanel: Ref<KeyboardPanel | undefined> = ref();

/** The bottom bar is away: the keyboard is up, or a panel is standing in for it. */
export const typing: ComputedRef<boolean> = computed(() => keyboardOpen.value || keyboardPanel.value !== undefined);

/** Whether the toolbar is drawn: on the page, for an editor, while it is being typed into or a panel is open. */
export const keyboardBarShown: ComputedRef<boolean> = computed(
    () =>
        mobileScreen.value === "page" &&
        keyboardTarget.value !== undefined &&
        (keyboardPanel.value !== undefined || (keyboardOpen.value && editorFocused.value))
);

/** A keyboard we have not seen yet is assumed to be about this tall; most phones' are a little more. */
const FALLBACK_KEYBOARD = 300;

/**
 * The panel's height in pixels. With the keyboard down it is the keyboard's; with it up — somebody
 * typing into the panel's own search — it shares what is left, rather than pushing the text off.
 */
export const panelHeight: ComputedRef<number> = computed(() => {
    const room = viewportHeight.value;
    const keyboard = Math.min(Math.max(keyboardHeight.value || FALLBACK_KEYBOARD, 200), room * 0.6);
    return keyboardOpen.value ? Math.min(keyboard, room * 0.45) : keyboard;
});

/**
 * How far the panel has been pulled down by its handle, in pixels. The page's bottom follows it
 * (`MobileShell`'s `--mobile-bar`), so what the sheet uncovers is the page growing into the room —
 * as it does when the keyboard slides away — rather than an empty strip until the drag ends.
 */
export const panelPull: Ref<number> = ref(0);

/** Whether the editor is keeping the keyboard away for a panel (`quiet`) — so its focus is not the keyboard's. */
let quieted = false;

function quiet(on: boolean): void {
    const target = keyboardTarget.value;
    quieted = on && target?.quiet !== undefined;
    target?.quiet?.(on);
}

/**
 * A panel in the keyboard's place. The keyboard goes, and the editor is told to keep it away while
 * the panel is up (`quiet`), so tapping the text above moves the caret the way it does with the
 * keyboard up, instead of bringing the keyboard back over the panel.
 */
export function openPanel(panel: KeyboardPanel): void {
    keyboardPanel.value = panel;
    quiet(true);
    keyboardTarget.value?.blur();
}

/**
 * Back to typing: the editor takes the focus, and the panel goes once the keyboard is up again. Out
 * and back in, because the editor may already have the focus — a tap in the text while the panel was
 * up — and focusing what is focused does not ask for a keyboard.
 */
export function backToKeyboard(): void {
    const target = keyboardTarget.value;
    if (!target) {
        return;
    }
    quiet(false);
    if (target.focused()) {
        target.blur();
    }
    target.focus();
}

/** Done with the panel, and with writing: the editor keeps no focus there would be no keyboard for. */
export function closePanel(): void {
    if (keyboardPanel.value === undefined) {
        return;
    }
    keyboardPanel.value = undefined;
    const target = keyboardTarget.value;
    if (target?.focused()) {
        target.blur();
    }
}

// However the panel went — closed, the keyboard back, another page in front — the editor's text asks
// for the keyboard again, and nothing is left pulled.
watch(keyboardPanel, (panel, was) => {
    if (was !== undefined && panel === undefined) {
        quiet(false);
    }
    panelPull.value = 0;
});

// Not on the focus alone: the keyboard takes a moment to come up, and dropping the panel before it
// has would show the bottom bar for that moment, between the two.
//
// Not while the editor is quiet either: its focus then is a tap in the text with the panel up, and a
// keyboard still sliding away from the panel's own search field is not the keyboard coming back.
watch([keyboardOpen, editorFocused], ([open, focused]) => {
    if (open && focused && !quieted) {
        keyboardPanel.value = undefined;
    }
});

const NOT_TEXT = new Set([
    "button",
    "checkbox",
    "color",
    "file",
    "hidden",
    "image",
    "radio",
    "range",
    "reset",
    "submit"
]);

/** The focused element, followed down through shadow roots — a plugin's editor is inside one. */
export function takesText(start: Element | null): boolean {
    let element = start;
    while (element?.shadowRoot?.activeElement) {
        element = element.shadowRoot.activeElement;
    }
    if (!(element instanceof HTMLElement)) {
        return false;
    }
    if (element instanceof HTMLTextAreaElement) {
        return !element.readOnly && !element.disabled;
    }
    if (element instanceof HTMLInputElement) {
        return !element.readOnly && !element.disabled && !NOT_TEXT.has(element.type);
    }
    return element.isContentEditable;
}

/** Keeps {@link keyboardOpen} current until the returned function is called. */
export function watchKeyboard(): () => void {
    const track = keyboardTracker();
    const viewport = window.visualViewport;
    let frame = 0;
    const read = (): void => {
        frame = 0;
        const scale = viewport?.scale ?? 1;
        const reading = track({
            width: (viewport?.width ?? window.innerWidth) * scale,
            height: (viewport?.height ?? window.innerHeight) * scale,
            editing: takesText(document.activeElement)
        });
        if (keyboardTarget.value && !keyboardTarget.value.element.isConnected) {
            keyboardTarget.value = undefined;
            keyboardPanel.value = undefined;
        }
        keyboardOpen.value = reading.open;
        if (reading.open) {
            keyboardHeight.value = reading.covered;
        }
        viewportHeight.value = window.innerHeight;
        editorFocused.value = keyboardTarget.value?.focused() ?? false;
    };
    // A frame later, not at once: during `focusout` the focus has not landed anywhere yet, and the
    // keyboard's own resizes arrive in a burst while it slides.
    const schedule = (): void => {
        frame ||= requestAnimationFrame(read);
    };
    const offered = (event: Event): void => {
        keyboardTarget.value = (event as CustomEvent<KeyboardTarget>).detail;
        schedule();
    };
    read();
    document.addEventListener(KEYBOARD_TARGET_EVENT, offered);
    viewport?.addEventListener("resize", schedule);
    window.addEventListener("resize", schedule);
    document.addEventListener("focusin", schedule);
    document.addEventListener("focusout", schedule);
    return () => {
        cancelAnimationFrame(frame);
        document.removeEventListener(KEYBOARD_TARGET_EVENT, offered);
        viewport?.removeEventListener("resize", schedule);
        window.removeEventListener("resize", schedule);
        document.removeEventListener("focusin", schedule);
        document.removeEventListener("focusout", schedule);
        keyboardOpen.value = false;
        keyboardTarget.value = undefined;
        keyboardPanel.value = undefined;
    };
}
