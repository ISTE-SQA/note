import { runningInDesktop, runningOnAndroid } from "@/lib/window-controls";
import { useMediaQuery } from "@vueuse/core";
import { computed, type Ref } from "vue";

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
