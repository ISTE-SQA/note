<script setup lang="ts">
/**
 * One row of the rail above an answer — a thinking block or a tool call.
 *
 * The rail is a single vertical line with the icons sitting on it, so a turn that searched three
 * times and thought twice reads as one sequence of things that happened rather than as five separate
 * cards. The line is drawn per row (a segment above the icon, a segment below it) instead of as one
 * element behind the group, because the rows are separate components and a shared backdrop would have
 * to know all their heights.
 *
 * The line starts and ends *at an icon*, never beside one: the first row's upper segment and the last
 * row's lower segment are hidden rather than removed, so every row keeps the same geometry and the
 * icons stay on one axis. `expanded` is the exception at the bottom — a row showing its detail keeps
 * the line running down beside it, which is what brackets the detail as belonging to that step.
 */
defineProps<{ first?: boolean; last?: boolean; expanded?: boolean }>();
</script>

<template>
    <div class="flex gap-2" data-slot="step-row">
        <div class="flex w-4 shrink-0 flex-col items-center">
            <!-- 4px + half of the icon puts the icon's centre 12px down, on the centre of the first
                 line of text beside it (the label's `py-1` plus half a `text-xs` line box). -->
            <span class="h-1 w-px flex-none bg-border" :class="first && 'opacity-0'" />
            <span class="flex size-4 flex-none items-center justify-center text-muted-foreground [&_svg]:size-3.5">
                <slot name="icon" />
            </span>
            <span class="w-px flex-1 bg-border" :class="last && !expanded && 'opacity-0'" />
        </div>
        <div class="min-w-0 flex-1 pb-1.5">
            <slot />
        </div>
    </div>
</template>
