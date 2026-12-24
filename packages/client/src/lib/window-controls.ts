import { logger } from "@/lib/logger";
import { computed, ref, type ComputedRef, type Ref } from "vue";

/**
 * How much of the top edge belongs to the window's own buttons (ADR 0002).
 *
 * The desktop app has no title bar — the shell has not had one since Milestone 5, and reintroducing
 * one to hold three buttons would spend a whole row of the window on nothing. So the minimise,
 * maximise and close buttons are drawn by the platform *over* the page, at the top right on Windows
 * and at the top left on macOS, and the shell's job is to not put anything underneath them.
 *
 * The measurement comes from the browser where there is one to ask: `navigator.windowControlsOverlay`
 * reports the rectangle the page still owns, and fires `geometrychange` when the window is maximised,
 * restored, resized or, on macOS, put in full screen. Where the API is missing the desktop app's own
 * bridge answers with the inset it arranged, so "how much space is spoken for" has
 * one shape everywhere.
 *
 * In a browser this is all zero and nothing changes, which is the point: the same shell runs in both.
 */

export interface ControlsInset {
    /** Which edge the buttons are on. `right` on Windows and Linux, `left` on macOS. */
    side: "left" | "right";
    /** How wide they are, in CSS pixels. Zero in a browser. */
    width: number;
    /** How tall the draggable strip is. Zero in a browser. */
    height: number;
}

const none: ControlsInset = { side: "right", width: 0, height: 0 };

export const controlsInset: Ref<ControlsInset> = ref(none);

/** Whether the window's buttons are over its left edge right now: macOS, and not in full screen. */
export const controlsOnLeft: ComputedRef<boolean> = computed(
    () => controlsInset.value.side === "left" && controlsInset.value.width > 0
);

/**
 * How wide the shell's own buttons beside the window controls are, in CSS pixels (ADR 0194).
 *
 * The downloads button sits in the same corner as the platform's buttons and is kept clear of the
 * same way: the strip underneath pads itself by both. Zero while there is nothing there — the
 * downloads button only exists while something has been downloaded.
 */
export const besideControls: Ref<number> = ref(0);

/**
 * Records how wide the shell's own buttons beside the window controls are, as {@link besideControls} and
 * as the `--note-beside-controls` CSS variable the drag strip pads itself by.
 */
export function reserveBesideControls(width: number): void {
    besideControls.value = width;
    document.documentElement.style.setProperty("--note-beside-controls", `${width}px`);
}

/** Whether the shell is running inside the desktop app at all. Read by the drag regions. */
export const isDesktop: Ref<boolean> = ref(false);

/**
 * Whether the native app around this shell is the Android one (ADR 0211). It says `desktop: true` —
 * it keeps a copy and draws notifications, which is what that flag gates — and names its
 * platform, so the few things that are about a *computer* (an updater, a quit button) can stand aside.
 */
export function runningOnAndroid(): boolean {
    return (globalThis as { note?: NativeBridge }).note?.platform === "android";
}

/** Whether this shell is in the desktop app on a Mac, in full screen or not. */
export function runningOnMac(): boolean {
    return (globalThis as { note?: NativeBridge }).note?.platform === "darwin";
}

/**
 * What {@link isDesktop} says, answered without waiting for {@link startWindowControls}.
 *
 * The login view runs before the shell boots, and the passkey button on it has to know which of the
 * two clients it is being drawn in (ADR 0068). Reading the bridge is cheap and is true from the first
 * frame, where the ref is only true from whenever the shell got round to asking.
 */
export function runningInDesktop(): boolean {
    return (globalThis as { note?: NativeBridge }).note?.desktop === true;
}

interface NativeBridge {
    desktop?: boolean;
    platform?: string;
    controlsRect?: () => Promise<{ side: "left" | "right"; width: number; height: number }>;
    setTheme?: (dark: boolean) => void;
    saveFile?: (name: string, mime: string, text: string) => string | null;
}

/**
 * Saves text the shell built into the phone's Downloads, since an `<a download>` on a `blob:` URL goes
 * nowhere in the Android app's WebView. The name it was stored under, `null` when the app could not
 * write it, and `undefined` when this is not an app that can — a browser, or an Android app older
 * than the bridge method, where the caller must say so rather than seem to have saved something.
 */
export function saveFileNatively(name: string, mime: string, text: string): string | null | undefined {
    const save = (globalThis as { note?: NativeBridge }).note?.saveFile;
    return save ? save(name, mime, text) : undefined;
}

/**
 * Tells the desktop app which theme the buttons are being drawn over.
 *
 * They are the platform's, painted over the page, and only the page knows whether it is dark. A dark
 * shell with dark glyphs is three invisible buttons. Called from the theme module, which is where the
 * answer changes; a no-op in a browser.
 */
export function publishTheme(dark: boolean): void {
    (globalThis as { note?: NativeBridge }).note?.setTheme?.(dark);
}

interface Overlay {
    visible: boolean;
    getTitlebarAreaRect(): { x: number; y: number; width: number; height: number };
    addEventListener(type: "geometrychange", listener: () => void): void;
}

/**
 * Starts watching, and publishes the answer as CSS custom properties on the root element.
 *
 * Custom properties rather than a prop threaded through the component tree: the one consumer today is
 * the tab strip of a single pane, the next is the side rail on macOS, and neither has any other
 * reason to know which pane it is or what platform this is.
 */
export function startWindowControls(): void {
    const bridge = (globalThis as { note?: NativeBridge }).note;
    isDesktop.value = bridge?.desktop === true;
    if (!isDesktop.value) {
        return;
    }

    const overlay = (navigator as unknown as { windowControlsOverlay?: Overlay }).windowControlsOverlay;
    if (overlay) {
        const measure = (): void => {
            const rect = overlay.getTitlebarAreaRect();
            // The API hands back what the *page* still owns, so what the buttons take is what is left
            // of the window on either side of it. Which side that is falls out of where the rectangle
            // starts: an inset on the left means the buttons are on the left.
            const right = Math.max(0, window.innerWidth - (rect.x + rect.width));
            const left = Math.max(0, rect.x);
            apply(
                overlay.visible
                    ? {
                          side: left > right ? "left" : "right",
                          width: Math.max(left, right),
                          height: rect.height || 0
                      }
                    : none
            );
        };
        measure();
        overlay.addEventListener("geometrychange", measure);
        // The overlay only reports its own rectangle, and the window can change width without the
        // titlebar area changing — a maximise on some platforms — so the window is watched too.
        window.addEventListener("resize", measure);
        return;
    }

    // No overlay API: ask the app what it arranged.
    void bridge?.controlsRect?.().then(apply, (error: unknown) => {
        logger.warn("could not measure the window controls", error);
    });
}

function apply(inset: ControlsInset): void {
    controlsInset.value = inset;
    const style = document.documentElement.style;
    style.setProperty("--note-controls-width", `${inset.width}px`);
    style.setProperty("--note-controls-height", `${inset.height}px`);
    style.setProperty("--note-controls-left", inset.side === "left" ? `${inset.width}px` : "0px");
    style.setProperty("--note-controls-right", inset.side === "right" ? `${inset.width}px` : "0px");
}
