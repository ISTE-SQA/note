<script setup lang="ts">
import { useId } from "vue";

/**
 * The Note mark: a hexagon badge, a book, a spark.
 *
 * Three ingredients, one each: the hexagon is the family resemblance to the other tools in this
 * house, the book is what the platform holds, and the spark is the agent that reads it. They are
 * stacked rather than merged so the mark survives being 20 pixels wide in the side rail — at that
 * size the eye gets the silhouette (a hexagon), one interior shape (a book) and one accent (a
 * spark), and anything more becomes texture.
 *
 * The badge is filled from the brand token rather than from `currentColor`, because this is the one
 * place in the shell that is allowed to be a colour instead of a shade; the spark is the exception's
 * exception, and stays warm in both themes so it reads as *light* rather than as another blue shape.
 */
// Ids must be unique per instance: two marks on one page would otherwise share a gradient, and
// whichever unmounts first takes it away from the other.
const gradientId = useId();
</script>

<template>
    <!-- `class` reaches the svg through attribute fallthrough; there is no prop for it on purpose. -->
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <defs>
            <linearGradient :id="gradientId" x1="4" y1="2" x2="20" y2="21" gradientUnits="userSpaceOnUse">
                <stop offset="0" stop-color="var(--brand)" />
                <stop offset="1" stop-color="var(--brand)" stop-opacity="0.72" />
            </linearGradient>
        </defs>

        <!-- The badge. Rounded joins rather than a rounded-rect approximation: a hexagon read at this
             size is mostly its corners. -->
        <path
            d="M12 1.9 20.2 6.6 20.2 15.9 12 20.6 3.8 15.9 3.8 6.6Z"
            :fill="`url(#${gradientId})`"
            :stroke="`url(#${gradientId})`"
            stroke-width="1.7"
            stroke-linejoin="round"
        />

        <!-- A book, closed, seen from the front: one shape and its spine, and nothing else. Ruled
             lines were the obvious next detail and they are exactly what turns to grey mush at the
             twenty pixels this mark spends its life at. Drawn in the badge's foreground so it stays
             legible whatever the gradient is doing behind it. -->
        <path
            d="M8.3 7.5h7.4a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H8.3a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1Z"
            fill="var(--brand-foreground)"
            fill-opacity="0.95"
        />
        <path d="M10 7.5v9" stroke="var(--brand)" stroke-opacity="0.5" stroke-width="1" />

        <!-- The spark, overlapping the top-right edge so it belongs to the badge without being locked
             inside it. Its own outline keeps it separate from the gradient underneath. -->
        <path
            d="M18.4 2.2c.42 2.02.96 2.56 2.98 2.98-2.02.42-2.56.96-2.98 2.98-.42-2.02-.96-2.56-2.98-2.98 2.02-.42 2.56-.96 2.98-2.98Z"
            fill="oklch(0.82 0.16 78)"
            stroke="var(--background)"
            stroke-width="0.7"
            stroke-linejoin="round"
        />
    </svg>
</template>
