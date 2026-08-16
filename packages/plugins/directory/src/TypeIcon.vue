<script setup lang="ts">
/**
 * A row glyph, drawn inline.
 *
 * The shell renders container icons from lucide, but a plugin cannot reach into the shell's icon set
 * and importing lucide here would bundle a second copy of it into every plugin. Two shapes — branch
 * and leaf — carry all the meaning this list needs, so they are inlined rather than imported.
 */
defineProps<{ kind: "directory" | "other" }>();
</script>

<template>
    <svg
        class="size-4 shrink-0 text-muted-foreground"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
    >
        <path
            v-if="kind === 'directory'"
            d="M4 20a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h4l2 3h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2Z"
        />
        <template v-else>
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" />
            <path d="M14 2v6h6" />
        </template>
    </svg>
</template>
