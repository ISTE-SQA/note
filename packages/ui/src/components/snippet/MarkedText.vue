<script setup lang="ts">
import { parseSnippet } from "../../lib/snippet.js";
import { computed } from "vue";

/**
 * A search snippet, rendered — the matched words highlighted, everything else as text.
 *
 * **Nothing here is ever handed to `v-html`.** `parseSnippet` reduces the string to runs of plain
 * text, and this template puts each run in a text node and builds the `<mark>` elements itself. A
 * snippet is user-authored content and this is the one place it reaches the DOM of a result list;
 * `lib/snippet.ts` has the reasoning about why both ends own the escaping.
 *
 * In `@note/ui` because plugins draw their own rows (ADR 0059) and this rule has to hold inside a
 * plugin bundle exactly as it does in the shell.
 *
 * The highlight itself is styled in `base.css`, on `.note-snippet mark`, for the same reason: that
 * sheet is adopted into every shadow root, and a Tailwind utility here would be compiled into the
 * shell's stylesheet and into no plugin's.
 */
const props = defineProps<{ text: string; class?: string }>();

const segments = computed(() => parseSnippet(props.text));
</script>

<template>
    <span class="note-snippet" :class="props.class" data-testid="search-snippet">
        <template v-for="(segment, index) in segments" :key="index">
            <mark v-if="segment.marked">{{ segment.text }}</mark>
            <template v-else>{{ segment.text }}</template>
        </template>
    </span>
</template>
