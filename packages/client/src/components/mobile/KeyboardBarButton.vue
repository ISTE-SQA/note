<script setup lang="ts">
import { cn } from "@note/ui/lib/utils";

/**
 * One button of the writing bar above the phone's keyboard: the bar's whole height to be pressed in,
 * a circle drawn inside it, lit while `pressed`. The icon is the slot; `@click` and test ids fall
 * through to the button.
 */
defineProps({
    label: { type: String, required: true },
    /** `undefined` for a button that is not a toggle, so it carries no `aria-pressed` at all. */
    pressed: { type: Boolean, default: undefined }
});

/** Each button keeps the bar's whole height to be pressed in; what is drawn is a circle inside it. */
const BUTTON = cn(
    "group flex size-11 shrink-0 items-center justify-center text-muted-foreground outline-none",
    "[-webkit-tap-highlight-color:transparent] focus-visible:[&>span]:ring-3 focus-visible:[&>span]:ring-ring/50"
);
const ICON =
    "flex size-9 items-center justify-center rounded-full transition-colors group-active:bg-accent [&>svg]:size-5";
const PRESSED = "bg-brand/15 text-brand dark:bg-brand/25";
</script>

<template>
    <button type="button" tabindex="-1" :class="BUTTON" :aria-label="label" :aria-pressed="pressed">
        <span :class="cn(ICON, pressed && PRESSED)"><slot /></span>
    </button>
</template>
