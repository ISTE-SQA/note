<script setup lang="ts">
/**
 * One row of the rail above an answer — a thinking block or a tool call.
 *
 * The rail is a single vertical line with the icons sitting on it, so a turn that searched three
 * times and thought twice reads as one sequence of things that happened rather than as five separate
 * cards. The line is drawn per row (a segment above the icon, a segment below it) instead of as one
 * element behind the group, because the rows are separate components and a shared backdrop would have
 * to know all their heights.
 */
defineProps<{ first: boolean; last: boolean }>();
</script>

<template>
    <div class="flex gap-2" data-slot="step-row">
        <div class="relative flex w-4 shrink-0 flex-col items-center">
            <span class="w-px flex-none bg-border" :class="first ? 'h-1.5 opacity-0' : 'h-1.5'" />
            <span class="flex size-4 items-center justify-center text-muted-foreground [&_svg]:size-3.5">
                <slot name="icon" />
            </span>
            <span class="w-px flex-1 bg-border" :class="last && 'opacity-0'" />
        </div>
        <div class="min-w-0 flex-1">
            <slot />
        </div>
    </div>
</template>
