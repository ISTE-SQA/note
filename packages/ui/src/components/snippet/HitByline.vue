<script setup lang="ts">
import MarkedText from "./MarkedText.vue";
import RelativeTime from "../time/RelativeTime.vue";
import { markWords } from "../../lib/snippet.js";

/**
 * The first line of a plugin's search-hit row for something somebody said or sent (ADR 0059): who,
 * where, and when — each drawn only when it is not empty.
 *
 * "Where" shrinks to nothing as the reader gets closer to it, and the row works it out; here it is
 * the line's **first thing to go**: it is context beside a name that is the answer, so it ellipses
 * rather than pushing the person out of a 340px panel. The time goes to the far edge, where every
 * mail and chat client puts it and where it stops sitting between the two things being read
 * together.
 */
defineProps<{
    /** Who sent or said it, marked with the query's words. */
    name: string;
    /** Where it is, already relative to where the reader is standing. */
    place: string;
    /** When, as an ISO timestamp, drawn relative to now. */
    when: string;
    /** The query's words, marked in the name and the place. */
    words: readonly string[];
}>();
</script>

<template>
    <span class="flex min-w-0 items-baseline gap-[0.4rem] text-[0.75rem]">
        <MarkedText v-if="name" :text="markWords(name, words)" class="truncate font-semibold" />
        <MarkedText
            v-if="place"
            :text="markWords(place, words)"
            class="min-w-0 shrink-[9] truncate text-muted-foreground"
        />
        <RelativeTime
            v-if="when"
            :value="when"
            class="ml-auto flex-none pl-[0.4rem] whitespace-nowrap text-muted-foreground"
        />
    </span>
</template>
