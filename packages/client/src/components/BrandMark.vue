<script setup lang="ts">
import { useId } from "vue";

/**
 * The Note mark: a hexagon holding three lines of text, the last of them closed by a spark.
 *
 * Three ingredients, one each — the hexagon is the family resemblance to the other tools in this
 * house, the lines are what the platform holds, and the spark is the agent that reads them. The
 * geometry is drawn on Lucide's 24 × 24 grid so the mark sits correctly beside the icons it shares a
 * rail with, and it is deliberately solid rather than stroked: five stroked elements turn to grey
 * texture at the twenty pixels this thing spends its life at, while a filled hexagon keeps its
 * silhouette all the way down to a favicon.
 *
 * The colours are literal, not tokens. Everything else in the shell is a shade that follows the
 * theme; this is the one element that *is* a colour, and a logo that changes hue between light and
 * dark is two logos. The amber ramp here is the same one `--brand` is cut from, which is why the
 * active view group and this mark read as the same thing.
 *
 * Ids must be unique per instance: two marks on one page would otherwise share a gradient, and
 * whichever unmounts first takes it away from the other.
 */
const gradientId = useId();
</script>

<template>
    <!-- `class` reaches the svg through attribute fallthrough; there is no prop for it on purpose. -->
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <defs>
            <linearGradient :id="gradientId" x1="3" y1="2" x2="21" y2="22" gradientUnits="userSpaceOnUse">
                <stop offset="0" stop-color="#FFD24D" />
                <stop offset=".55" stop-color="#F7B01E" />
                <stop offset="1" stop-color="#E07C0A" />
            </linearGradient>
        </defs>

        <!-- The badge. A regular pointy-top hexagon with 3.4 corners, solved for Lucide's padding
             rules rather than drawn: `docs/brand/generator` has the Python that solved it. -->
        <path
            d="M 10.3 2.781 A 3.4 3.4 0 0 1 13.7 2.781 L 19.133 5.919 A 3.4 3.4 0 0 1 20.833 8.863 L 20.833 15.137 A 3.4 3.4 0 0 1 19.133 18.081 L 13.7 21.219 A 3.4 3.4 0 0 1 10.3 21.219 L 4.867 18.081 A 3.4 3.4 0 0 1 3.167 15.137 L 3.167 8.863 A 3.4 3.4 0 0 1 4.867 5.919 L 10.3 2.781 Z"
            :fill="`url(#${gradientId})`"
        />

        <!-- Three lines of text, tapering, knocked out of the badge. -->
        <g stroke="#1B1408" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
            <path d="M 6.797 8.463 H 16.4" />
            <path d="M 6.797 11.968 H 13.204" />
            <path d="M 6.797 15.474 H 10.502" />
        </g>

        <!-- The spark, filled rather than stroked on purpose: at this size a stroked four-point star
             collapses into a blob, and the solid mass is what still reads at 16 px. Its dark outline
             is what keeps it separate from the third line it overlaps. -->
        <path
            d="M 17.681 15.474 Q 15.716 15.959 15.231 17.924 Q 14.745 15.959 12.781 15.474 Q 14.745 14.989 15.231 13.024 Q 15.716 14.989 17.681 15.474 Z"
            fill="#FFF6DC"
            stroke="#1B1408"
            stroke-width="1.1"
            stroke-linejoin="round"
        />
    </svg>
</template>
