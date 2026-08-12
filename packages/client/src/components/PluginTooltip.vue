<script setup lang="ts">
import { activeTooltip, dismissTooltip } from "@/state/tooltip";
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";

/**
 * The single host for `UiApi.tooltip`, mounted once in `App.vue` — in the shell's DOM, not in a
 * plugin's shadow root, exactly as `ContainerPickerDialog` is.
 *
 * It looks like `components/ui/tooltip`'s content because it is the same thing wearing the same
 * classes; what it cannot borrow is reka's positioning, which needs a trigger inside the same tree.
 * The anchor is a rect a plugin's element handed over instead, so the arithmetic is here.
 *
 * `aria-hidden`, and with no `role="tooltip"`: the element being described is behind a shadow boundary
 * and cannot point at this with `aria-describedby`, so a screen reader would announce a label with
 * nothing to attach it to. Plugins label their controls with `aria-label`; this is for eyes.
 */
const box = ref<HTMLElement>();
/** Undefined until the label has been measured, which is what the first frame is for. */
const placement = ref<{ left: number; top: number } | undefined>(undefined);

/** Kept clear of the window's edges by this much, and pushed this far off the trigger. */
const margin = 8;
const offset = 6;

watch(activeTooltip, async (tip) => {
    placement.value = undefined;
    if (!tip) {
        return;
    }
    // The label has to exist before it can be measured; until it has been, it is rendered with
    // `opacity: 0` rather than at the wrong place.
    await nextTick();
    const size = box.value?.getBoundingClientRect();
    if (!size) {
        return;
    }

    const { anchor, side } = tip;
    const horizontal = side === "left" || side === "right";
    const left = horizontal
        ? side === "left"
            ? anchor.left - size.width - offset
            : anchor.right + offset
        : anchor.left + anchor.width / 2 - size.width / 2;
    const top = horizontal
        ? anchor.top + anchor.height / 2 - size.height / 2
        : side === "top"
          ? anchor.top - size.height - offset
          : anchor.bottom + offset;

    placement.value = {
        left: clamp(left, margin, window.innerWidth - size.width - margin),
        top: clamp(top, margin, window.innerHeight - size.height - margin)
    };
});

function clamp(value: number, low: number, high: number): number {
    return Math.max(low, Math.min(Math.max(low, high), value));
}

const style = computed(() => ({
    left: `${placement.value?.left ?? 0}px`,
    top: `${placement.value?.top ?? 0}px`,
    opacity: placement.value ? "1" : "0"
}));

// Anything that moves the trigger invalidates a rect that was read once. Re-measuring on every scroll
// frame would be the other answer; dismissing is cheaper and is what a tooltip whose trigger has just
// scrolled out from under the pointer should do anyway.
window.addEventListener("scroll", dismissTooltip, { capture: true, passive: true });
window.addEventListener("resize", dismissTooltip, { passive: true });
onBeforeUnmount(() => {
    window.removeEventListener("scroll", dismissTooltip, { capture: true });
    window.removeEventListener("resize", dismissTooltip);
});
</script>

<template>
    <div
        v-if="activeTooltip"
        ref="box"
        class="animate-in fade-in-0 zoom-in-95 pointer-events-none fixed z-50 w-fit max-w-64 rounded-md bg-foreground px-3 py-1.5 text-xs text-balance text-background"
        :style="style"
        aria-hidden="true"
        data-testid="plugin-tooltip"
    >
        {{ activeTooltip.label }}
    </div>
</template>
