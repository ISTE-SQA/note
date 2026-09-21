import { useMediaQuery } from "@vueuse/core";
import type { Ref } from "vue";

/**
 * Narrow enough that a split layout cannot be read. By width only, not by pointer: a desktop window
 * dragged narrow gets the same screens, which is also how the phone layout is tested in a browser.
 *
 * On its own rather than in `state/mobile.ts` because the layout store reads it too (a phone has no
 * preview tabs), and `state/mobile.ts` imports the layout store.
 */
export const compact: Ref<boolean> = useMediaQuery("(max-width: 767px)");
