<script setup lang="ts">
import { computed } from "vue";

/**
 * The character in front of a room's name, which is how a chat says what kind of room it is.
 *
 * `#` for a public channel and `@` for a direct message are what every client uses and what everyone
 * reads without being told. A private channel is a **padlock**, and it is drawn rather than typed:
 * 🔒 is an emoji, and an emoji is a font question — on a machine without a colour emoji font it is a
 * hollow box, which reads as "something is broken" rather than as "this one is private". An inline
 * SVG is the same fourteen pixels everywhere.
 */
const props = defineProps<{
    /** `c` public, `p` private, `d` direct. */
    kind: string;
    /** Set when the room is a discussion, which outranks its kind: it hangs off another room. */
    discussion?: boolean;
}>();

const glyph = computed(() => {
    if (props.discussion) {
        return "↳";
    }
    return props.kind === "d" ? "@" : props.kind === "p" ? "" : "#";
});
</script>

<template>
    <span class="inline-flex items-center justify-center text-muted-foreground" aria-hidden="true">
        <svg v-if="!glyph" viewBox="0 0 24 24" width="12" height="12">
            <path
                d="M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
            />
        </svg>
        <template v-else>{{ glyph }}</template>
    </span>
</template>
