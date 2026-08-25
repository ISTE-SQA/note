<script setup lang="ts">
import { MarkedText } from "@note/ui/snippet";

/**
 * A `ts_headline` snippet, rendered.
 *
 * The component is `@note/ui`'s since ADR 0059's plugin rows needed the same one — a chat message's
 * row is drawn inside a plugin bundle and must not hand a snippet to `v-html` either. This wrapper
 * stays because the shell's call sites name it, and because the shell's snippets are the server's
 * where a plugin's are its own: if the two ever need to differ, this is where that would be said.
 */
defineProps<{ text: string; class?: string }>();
</script>

<template>
    <MarkedText :text="text" :class="$props.class" />
</template>
