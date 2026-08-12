<script setup lang="ts">
import { useTimeAgo } from "@vueuse/core";
import { computed, toRef } from "vue";

/**
 * A moment in time, as everywhere in the shell shows one: "3 minutes ago", with the real date and
 * time on hover.
 *
 * Relative because that is the question people are actually asking of a timestamp on a search hit or
 * a notification — *how fresh is this* — and "12 Aug 2026" makes them do the subtraction. Absolute on
 * hover because the exact moment does matter sometimes, and losing it entirely would be a worse trade.
 *
 * Live, not computed once on render: `useTimeAgo` keeps a shared clock and re-renders the label as it
 * goes stale, so a list left open does not sit there claiming something happened "just now" an hour
 * later. The cost is one interval per mounted label, which is why the interval is a minute rather than
 * the library's default half-minute — nothing here is measured in seconds.
 *
 * `<time>` rather than a span: the machine-readable instant belongs in the markup, and a screen reader
 * announcing "3 minutes ago" is reading the same thing the eye is.
 */
const props = defineProps<{ value: string }>();

const parsed = computed(() => {
    const time = Date.parse(props.value);
    return Number.isNaN(time) ? undefined : new Date(time);
});

const ago = useTimeAgo(
    toRef(() => parsed.value ?? new Date()),
    { updateInterval: 60_000 }
);

const label = computed(() => (parsed.value ? ago.value : ""));

const absolute = computed(() => parsed.value?.toLocaleString() ?? "");
</script>

<template>
    <time v-if="label" :datetime="value" :title="absolute">{{ label }}</time>
</template>
