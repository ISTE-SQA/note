<script setup lang="ts">
import type { TooltipRootEmits, TooltipRootProps } from "reka-ui"
import { reactiveOmit } from "@vueuse/core"
import { TooltipRoot } from "reka-ui"
import { ref, watch } from "vue"
import { tooltipMayOpen } from "@note/ui/lib/gesture"

/**
 * reka's tooltip, with its open state held out here so an unasked-for one can be refused.
 *
 * reka opens on `focus`, and the focus arrives on a trigger for reasons that have nothing to do with
 * the user asking about it — every overlay in the product hands the focus back to the control that
 * opened it as it closes. That label then has nothing left to close it: the pointer is elsewhere, so
 * no `pointerleave` is coming, and the focus stays put, so no `blur` is either. Closing the settings
 * dialog left "Settings and account" drawn over the sidebar until the next click.
 *
 * `lib/gesture` is the one place that knows whether the user asked (ADR 0109), and the shell's own `data-tip`
 * tooltip reads the same answer. Controlled rather than passive is what makes the refusal possible:
 * reka's root writes through this handler, and an open we do not want is simply one we do not
 * forward. A tooltip driven by its consumer — `v-model:open` — is that consumer's business and is
 * passed through untouched.
 *
 * Every boolean below defaults to `undefined` rather than to Vue's `false`, as reka's own props do.
 * Absent has to stay absent: `disabled`, `disableHoverableContent` and the rest are read from the
 * `TooltipProvider` when the root does not answer, and a wrapper that answers `false` for all of them
 * quietly makes the provider's settings unreachable — including `open`, whose `false` would have made
 * every tooltip here a controlled one that nobody controls.
 */

const props = withDefaults(defineProps<TooltipRootProps>(), {
  open: undefined,
  defaultOpen: undefined,
  delayDuration: undefined,
  disableHoverableContent: undefined,
  disableClosingTrigger: undefined,
  disabled: undefined,
  ignoreNonKeyboardFocus: undefined,
})
const emits = defineEmits<TooltipRootEmits>()

const delegated = reactiveOmit(props, "open")
const open = ref(props.open ?? props.defaultOpen ?? false)

watch(
  () => props.open,
  (value) => {
    if (value !== undefined)
      open.value = value
  },
)

function setOpen(value: boolean) {
  if (value && props.open === undefined && !tooltipMayOpen())
    return
  open.value = value
  emits("update:open", value)
}
</script>

<template>
  <TooltipRoot
    v-slot="slotProps"
    data-slot="tooltip"
    v-bind="delegated"
    :open="open"
    @update:open="setOpen"
  >
    <slot v-bind="slotProps" />
  </TooltipRoot>
</template>
