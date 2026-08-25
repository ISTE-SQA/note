<script setup lang="ts">
import { avatarColours, initialsOf } from "../lib/avatar";
import type { MessageInfo } from "../lib/config";
import { computed } from "vue";

/**
 * The circle with somebody's initials in it, which the list and a thread's entries both draw.
 *
 * It was the same `<span class="mail-avatar">` written twice against one rule in `style.css`, and the
 * rule had grown a companion — `.mail-entry .mail-avatar { grid-area: auto }` — whose whole job was to
 * undo a `grid-area` the *other* caller needed. That override only worked because the stylesheet is
 * unlayered and beats a Tailwind utility whatever the specificity says; `[grid-area:auto]` on the call
 * site was tried and lost. A component that carries its own appearance and lets each caller place it
 * removes the question: the list's row grid puts it in the `avatar` area from its own scoped block,
 * and an entry simply does not.
 *
 * **`shrink-0` is part of that appearance, not a caller's business.** A flex item's default is to
 * give up width, and the search panel's row is a flex row: the circle came out 18px wide inside a
 * 28px box — an ellipse with somebody's initials squeezed into it — the moment the mail beside it had
 * a long enough subject. A circle that is not round is not a smaller circle; it is a broken one. In
 * the list's grid it changes nothing, because a grid item is placed rather than flexed.
 *
 * `null` info is a real state, not a missing prop — a row whose sender could not be read still needs a
 * circle, or the grid's first column collapses and every row below it is a different shape.
 */
const props = defineProps<{ info?: MessageInfo | null }>();

const colours = computed(() => (props.info ? avatarColours(props.info) : null));
</script>

<template>
    <span
        class="mail-avatar grid size-7 shrink-0 place-items-center rounded-full text-[0.6875rem] leading-none font-semibold tracking-[0.02em] select-none"
        :class="!props.info && 'bg-muted'"
        :style="colours ? { background: colours.background, color: colours.foreground } : undefined"
        aria-hidden="true"
        >{{ props.info ? initialsOf(props.info) : "" }}</span
    >
</template>
