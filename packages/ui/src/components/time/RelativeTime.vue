<script setup lang="ts">
import { shortTimeAgo } from "./messages.js";
import { useIntervalFn, useTimeAgo } from "@vueuse/core";
import { computed, toRef } from "vue";

/**
 * A moment in time, as everywhere in the shell shows one: "3 min", with the real date and time on
 * hover.
 *
 * Relative because that is the question people are actually asking of a timestamp on a search hit or
 * a notification — *how fresh is this* — and "12 Aug 2026" makes them do the subtraction. Absolute on
 * hover because the exact moment does matter sometimes, and losing it entirely would be a worse trade.
 * Short because of where these sit; `messages.ts` says why, and owns the wording.
 *
 * Live, not computed once on render: `useTimeAgo` keeps a shared clock and re-renders the label as it
 * goes stale, so a list left open does not sit there claiming something happened "just now" an hour
 * later. The cost is one interval per mounted label, which is why the interval is a minute rather than
 * the library's default half-minute — nothing here is measured in seconds.
 *
 * `<time>` rather than a span: the machine-readable instant belongs in the markup, and a screen reader
 * announcing "3 min" is reading the same thing the eye is.
 *
 * ### The hover is `data-tip`
 *
 * ADR 0018: one tooltip for the whole product, drawn by the shell, found by a listener that reaches
 * through shadow roots. It is deliberately *not* reka's `Tooltip` component, and that is not a matter
 * of taste — this is drawn inside plugin bundles as well as in the shell, and a plugin bundles **its
 * own copy** of reka, whose `TooltipProvider` injection key is a different Symbol from the shell's.
 * The component throws while rendering there and takes the whole view down with it. An attribute has
 * no such problem.
 */
const props = defineProps<{ value: string }>();

/**
 * The caller's classes go on the `<time>`, by hand.
 *
 * They used to go nowhere at all: the root was reka's `Tooltip`, which renders no element of its own,
 * so every `class` a caller passed — `ml-auto`, `text-xs`, `shrink-0` — was dropped on the floor. The
 * timestamps in the notification centre and the run list were body-sized, unaligned, and wrapping
 * onto a second line, in four places that all believed they had styled them.
 */
defineOptions({ inheritAttrs: false });

const parsed = computed(() => {
    const time = Date.parse(props.value);
    return Number.isNaN(time) ? undefined : new Date(time);
});

const ago = useTimeAgo(
    toRef(() => parsed.value ?? new Date()),
    { scheduler: (tick) => useIntervalFn(tick, 60_000), messages: shortTimeAgo }
);

const label = computed(() => (parsed.value ? ago.value : ""));

const absolute = computed(() => parsed.value?.toLocaleString() ?? "");
</script>

<template>
    <!-- Never wrapped: "last week" over two lines is what doubled the height of a row. -->
    <time v-if="label" v-bind="$attrs" :datetime="value" :data-tip="absolute" class="whitespace-nowrap">
        {{ label }}
    </time>
</template>
