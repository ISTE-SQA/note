import { computed, ref, type ComputedRef } from "vue";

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

export const theme: ComputedRef<"light" | "dark"> = computed(() => (dark.value ? "dark" : "light"));
