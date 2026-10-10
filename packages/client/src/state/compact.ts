import { runningInDesktop, runningOnAndroid } from "@/lib/window-controls";
import { useMediaQuery } from "@vueuse/core";
import { computed, ref, watchEffect, type Ref } from "vue";

/** The width below which a split layout cannot be read, and the shorter side of a screen that is a phone. */
const PHONE_WIDTH = 768;

const narrow = useMediaQuery(`(max-width: ${PHONE_WIDTH - 1}px)`);

/**
 * Whether this shell is inside a desktop app window — Electron on a computer, as opposed to the
 * Android app, which says `desktop: true` as well and names its platform (ADR 0211).
 *
 * Read once: the bridge is on `globalThis` before the first frame, and a window cannot become a
 * different kind of app while it is open.
 */
const desktopWindow = runningInDesktop() && !runningOnAndroid();

/** The display's shorter side, in CSS pixels; what turning the phone swaps is the other one. */
function screenShortSide(): number {
    return typeof screen === "undefined" ? Number.POSITIVE_INFINITY : Math.min(screen.width, screen.height);
}

/**
 * Whether this is the Android app on a phone-sized screen ({@link phoneLayout}). Read again on a
 * resize, which is what folding or unfolding a phone is; a rotation reads the same answer.
 */
const phoneScreen = ref(runningOnAndroid() && screenShortSide() < PHONE_WIDTH);
if (runningOnAndroid() && typeof window !== "undefined") {
    window.addEventListener("resize", () => (phoneScreen.value = screenShortSide() < PHONE_WIDTH), { passive: true });
}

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
export const compact: Ref<boolean> = computed(() =>
    phoneLayout({ narrow: narrow.value, desktopWindow, phoneScreen: phoneScreen.value })
);

/**
 * **A phone keeps the phone's layout when it is turned on its side** (reported 2026-10-10).
 *
 * By width alone, a phone held sideways is 780–930 pixels wide and crossed the breakpoint, so turning
 * it swapped `MobileShell` for the desktop's shell — which unmounts every view in it and mounts it
 * again. Nothing else in the shell is as visible as what that does to a `<video>`: an inline one
 * stopped and started over from its poster, and one in full screen was taken out of the document,
 * which is what ends full screen in Chromium. The Android WebView's full screen is also the page
 * drawn at the size of the **whole display**, bars and all, so a phone already sideways with a
 * 360-pixel short side (a layout of 732 pixels beside its bars) crossed the line the moment full
 * screen began, and the video left full screen as soon as it entered it.
 *
 * So in the Android app the question is what the **screen** is, which turning it does not change:
 * a display whose shorter side is under the breakpoint is a phone, whichever way it is held. The
 * width still decides everywhere else — a tablet's split screen, a browser window dragged narrow —
 * because those are layouts somebody arranged, where a phone's rotation is a way of holding it.
 */
export function phoneLayout(input: { narrow: boolean; desktopWindow: boolean; phoneScreen: boolean }): boolean {
    return !input.desktopWindow && (input.narrow || input.phoneScreen);
}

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

/**
 * `data-phone-screen` on `<html>`: this shell keeps its layout through a rotation ({@link phoneLayout}).
 *
 * Read by the Android app before it turns the screen for a video in full screen (`MainActivity`).
 * The shell is the server's and the app is the phone's, so either can be the newer one — and a shell
 * from before this rule would answer the turn by unmounting the very video being shown.
 */
watchEffect(() => {
    if (typeof document !== "undefined") {
        document.documentElement.toggleAttribute("data-phone-screen", phoneScreen.value);
    }
});
