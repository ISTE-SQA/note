import { ref, type Ref } from "vue";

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
 * thing wanted over a keyboard that already takes half the screen.
 */
export const keyboardOpen: Ref<boolean> = ref(false);

/** How much shorter than its tallest the viewport must be for a keyboard; above an address bar's 56px. */
const SHORTER_BY = 120;

export interface ViewportReading {
    /** The visual viewport's size in CSS pixels at a scale of 1, so a pinch-zoom does not read as a keyboard. */
    width: number;
    height: number;
    /** Whether the focused element takes typed text. */
    editing: boolean;
}

/**
 * The decision, fed one reading at a time: the tallest height seen at the current width is the
 * viewport with no keyboard. A new width — the phone turned — starts that over.
 */
export function keyboardTracker(): (reading: ViewportReading) => boolean {
    let width = -1;
    let tallest = 0;
    return (reading) => {
        if (Math.round(reading.width) !== width) {
            width = Math.round(reading.width);
            tallest = reading.height;
        }
        tallest = Math.max(tallest, reading.height);
        return reading.editing && tallest - reading.height > SHORTER_BY;
    };
}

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
        keyboardOpen.value = track({
            width: (viewport?.width ?? window.innerWidth) * scale,
            height: (viewport?.height ?? window.innerHeight) * scale,
            editing: takesText(document.activeElement)
        });
    };
    // A frame later, not at once: during `focusout` the focus has not landed anywhere yet, and the
    // keyboard's own resizes arrive in a burst while it slides.
    const schedule = (): void => {
        frame ||= requestAnimationFrame(read);
    };
    read();
    viewport?.addEventListener("resize", schedule);
    window.addEventListener("resize", schedule);
    document.addEventListener("focusin", schedule);
    document.addEventListener("focusout", schedule);
    return () => {
        cancelAnimationFrame(frame);
        viewport?.removeEventListener("resize", schedule);
        window.removeEventListener("resize", schedule);
        document.removeEventListener("focusin", schedule);
        document.removeEventListener("focusout", schedule);
        keyboardOpen.value = false;
    };
}
