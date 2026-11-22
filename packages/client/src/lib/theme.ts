import { publishTheme } from "@/lib/window-controls";
import { useColorMode } from "@vueuse/core";
import { computed, ref, watchEffect, type ComputedRef } from "vue";

/**
 * The resolved theme, as one reactive source for the whole shell.
 *
 * It reads the `dark` class on `<html>` rather than owning the preference, because three different
 * things already write that class: the pre-paint script in `index.html`, `useColorMode` in `App.vue`
 * and the toggle in the shell header. Observing the result means the plugin-facing `PlatformInfo.theme`
 * can never disagree with what the user is actually looking at.
 */
const dark = ref(document.documentElement.classList.contains("dark"));

new MutationObserver(() => {
    dark.value = document.documentElement.classList.contains("dark");
}).observe(document.documentElement, { attributeFilter: ["class"] });

/** The theme on screen right now, as observed on `<html>`; what plugins see as `PlatformInfo.theme`. */
export const theme: ComputedRef<"light" | "dark"> = computed(() => (dark.value ? "dark" : "light"));

// The desktop app draws the window's buttons over the top of the page and cannot know the theme on
// its own (ADR 0002). Nothing happens in a browser.
watchEffect(() => publishTheme(dark.value));

/**
 * The preference itself — **light or dark, and nothing else**.
 *
 * There used to be a third setting, "match the system", and it was a worse answer than it sounds. A
 * person who has looked at this window and decided has decided; a preference that silently flips at
 * sunset because the operating system has an opinion is a surprise, not a service. What the system
 * says is still honoured where it is genuinely useful — on a first visit, where there is nothing else
 * to go on — and then it is written down as one of the two, so the toggle always has something
 * definite to flip and the settings dialog never shows a state you did not choose.
 *
 * One instance, exported: `useColorMode` called twice in one tab is two refs over one key that only
 * agree by accident.
 */
const systemPrefersDark = typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches;

export const colorMode = useColorMode({
    storageKey: "note.theme",
    initialValue: systemPrefersDark ? "dark" : "light"
});

// A browser that stored "auto" before the setting went away still has it. Resolve it once, to the
// thing it was already showing.
if (colorMode.value === "auto") {
    colorMode.value = systemPrefersDark ? "dark" : "light";
}

/** Flips the stored preference between light and dark. */
export function toggleTheme(): void {
    colorMode.value = colorMode.value === "dark" ? "light" : "dark";
}
