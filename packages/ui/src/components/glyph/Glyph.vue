<script setup lang="ts">
import { glyphs, type GlyphName } from "./glyphs.js";

/**
 * A line glyph drawn inline, `size` pixels square and decorative (`aria-hidden`): the control it sits
 * in carries the label. Classes land on the `<svg>`.
 *
 * Inline rather than an icon font or a library icon, because a plugin's asset budget is its own
 * bundle and these are the plugins' own drawings — the "open in a tab" arrow is the same glyph in
 * mail, chat and the calendar because it is the same act, and a person who has learned it in one
 * has learned it in all three.
 */
const props = withDefaults(defineProps<{ name: GlyphName; size?: number }>(), { size: 16 });
</script>

<template>
    <svg viewBox="0 0 24 24" :width="props.size" :height="props.size" aria-hidden="true">
        <path
            :d="glyphs[props.name].d"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            :stroke-linejoin="glyphs[props.name].join ? 'round' : undefined"
        />
    </svg>
</template>
