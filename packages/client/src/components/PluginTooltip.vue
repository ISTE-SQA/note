<script setup lang="ts">
import { activeTooltip, dismissTooltip, type TooltipSide } from "@/state/tooltip";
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
 *
 * ### It is `z-[90]`, above everything
 *
 * The shell's ladder is 50 for a popup or a dialog, 60 for a picker opened over one
 * (`ContainerPickerDialog`, `IconPickerDialog`) and 80 for the lightbox. This sat at 50 with them,
 * and it is mounted in `App.vue` — *inside* `#app` — while every one of those portals to the end of
 * the body. Equal `z-index` is settled by document order, so it lost to all of them: a `data-tip`
 * inside the notification tray drew underneath the tray, which is where it was reported.
 *
 * A tooltip is the one thing that is never wrong to have on top. It is `pointer-events-none`, so
 * being topmost costs nothing — it cannot take a click off whatever it is labelling — and it is
 * always describing something that is already above everything else, which is exactly why it was
 * asked for from there.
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

    const { anchor } = tip;
    const side =
        fits(tip.side, anchor, size) || !fits(opposite[tip.side], anchor, size) ? tip.side : opposite[tip.side];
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

const opposite: Record<TooltipSide, TooltipSide> = { top: "bottom", bottom: "top", left: "right", right: "left" };

/**
 * Whether the label has room on that side of its trigger, between the trigger and the window's edge.
 *
 * The clamp below is not enough on its own: it keeps the label on screen, and at an edge it does that
 * by sliding it **over the control it describes**. The chat header's "Check now" is the case that
 * showed it — 49px from the top of the window, with a two-line label wanting 58 — so the label came to
 * rest across the button it was explaining. Flipping to the other side is the answer everywhere except
 * where neither side fits, and there the caller keeps its preference and the clamp does what it can.
 */
function fits(side: TooltipSide, anchor: DOMRect, size: DOMRect): boolean {
    switch (side) {
        case "top":
            return anchor.top - size.height - offset >= margin;
        case "bottom":
            return anchor.bottom + size.height + offset <= window.innerHeight - margin;
        case "left":
            return anchor.left - size.width - offset >= margin;
        default:
            return anchor.right + size.width + offset <= window.innerWidth - margin;
    }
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
        class="animate-in fade-in-0 zoom-in-95 pointer-events-none fixed z-[90] w-fit max-w-64 rounded-md bg-foreground px-3 py-1.5 text-xs text-balance text-background"
        :style="style"
        aria-hidden="true"
        data-testid="plugin-tooltip"
    >
        {{ activeTooltip.label }}
    </div>
</template>
