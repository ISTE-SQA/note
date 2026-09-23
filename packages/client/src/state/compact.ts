import { runningInDesktop, runningOnAndroid } from "@/lib/window-controls";
import { useMediaQuery } from "@vueuse/core";
import { computed, watchEffect, type Ref } from "vue";

const narrow = useMediaQuery("(max-width: 767px)");

/**
 * Whether this shell is inside a desktop app window — Electron on a computer, as opposed to the
 * Android app, which says `desktop: true` as well and names its platform (ADR 0211).
 *
 * Read once: the bridge is on `globalThis` before the first frame, and a window cannot become a
 * different kind of app while it is open.
 */
const desktopWindow = runningInDesktop() && !runningOnAndroid();

/**
 * Narrow enough that a split layout cannot be read (ADR 0210).
 *
 * By width, not by pointer — a browser window dragged narrow gets the phone's screens, which is also
 * how the phone layout is tested. **Except in the desktop app**, which never gets them however small
 * its window is made. Resizing a window is something a person does on purpose, to put it beside
 * something else, and the answer to "there is not much room" there is a smaller rail and one pane,
 * not a different shell: a desktop window has a pointer, a keyboard and a layout somebody arranged,
 * and swapping it for the bottom bar loses all three. The phone is the app that has none of them.
 *
 * On its own rather than in `state/mobile.ts` because the layout store reads it too (a phone has no
 * preview tabs), and `state/mobile.ts` imports the layout store.
 */
export const compact: Ref<boolean> = computed(() => narrow.value && !desktopWindow);

/**
 * The same answer as a `data-phone` attribute on `<html>`, for the rules CSS has to make on its own.
 *
 * A menu marked `note-phone-sheet` is restyled into a panel at the bottom edge on a phone
 * (`@note/ui/base.css`), and it is done in CSS because the element being restyled is reka's — a
 * popper wrapper the shell never renders and has no component to pass a prop to. An attribute is how
 * a stylesheet reads a ref.
 *
 * Not a `@media (max-width: 767px)` in that sheet, which is where this would otherwise live and would
 * be one fewer moving part: the desktop app keeps its layout at any width, so width alone stopped
 * being the question (see above) and the sheet would put thumb-shaped menus in a pointer-shaped shell.
 *
 * `ContainerHost` writes the same attribute on each plugin's mount element, because a plugin's menus
 * are teleported inside its shadow root and no selector rooted at the document reaches them.
 */
watchEffect(() => {
    // Guarded because this module is imported for its ref by pure code the unit suites run in node —
    // the tree's flattening reads the row height — and there is no document there to mark.
    if (typeof document !== "undefined") {
        document.documentElement.toggleAttribute("data-phone", compact.value);
    }
});
