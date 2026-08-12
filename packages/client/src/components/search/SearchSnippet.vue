<script setup lang="ts">
import { parseSnippet } from "@/components/search/snippet";
import { computed } from "vue";

/**
 * A `ts_headline` snippet, rendered.
 *
 * Nothing here is ever handed to `v-html`: {@link parseSnippet} reduces the server's HTML to runs of
 * plain text, this template puts each run in a text node and rebuilds the `<mark>` elements itself.
 * See `snippet.ts` for which end owns the escaping and why both do.
 */
const props = defineProps<{ text: string; class?: string }>();

const segments = computed(() => parseSnippet(props.text));
</script>

<template>
    <span :class="props.class" data-testid="search-snippet">
        <template v-for="(segment, index) in segments" :key="index">
            <mark v-if="segment.marked" class="rounded-sm bg-primary/20 px-0.5 text-foreground">{{
                segment.text
            }}</mark>
            <template v-else>{{ segment.text }}</template>
        </template>
    </span>
</template>
