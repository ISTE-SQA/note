<script setup lang="ts">
import { useId } from "vue";

/**
 * The Note mark: a hexagon holding three lines of text, the last of them closed by a spark.
 *
 * Three ingredients, one each — the hexagon is the family resemblance to the other tools in this
 * house, the lines are what the platform holds, and the spark is the agent that reads them. This is
 * `docs/brand/icon-selected.svg`: the outlined variant, drawn on Lucide's 24 × 24 grid at a 2px
 * round-capped stroke, which is the same pen every other icon in the rail is drawn with. The mark
 * therefore sits *in* the icon set rather than beside it — it is simply the one that is amber. Its
 * floor is around twenty pixels; below that the five elements soften into each other, and the solid
 * `docs/brand/icon-badge.svg` is the variant to reach for instead.
 *
 * The colours are literal, not tokens. Everything else in the shell is a shade that follows the
 * theme; this is the one element that *is* a colour, and a logo that changes hue between light and
 * dark is two logos. It is also the only amber in the product: `--brand` stays blue because chrome
 * is drawn two pixels wide against white and needs a contrast the mark's amber cannot give without
 * turning brown — the note in `index.css` has the reasoning.
 *
 * Ids must be unique per instance: two marks on one page would otherwise share their gradients, and
 * whichever unmounts first takes them away from the other.
 */
const strokeId = useId();
const sparkId = useId();
</script>

<template>
    <!-- `class` reaches the svg through attribute fallthrough; there is no prop for it on purpose. -->
    <svg
        viewBox="0 0 24 24"
        fill="none"
        :stroke="`url(#${strokeId})`"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
    >
        <defs>
            <!-- Both ramps are `userSpaceOnUse` over the 24 × 24 box, so the gradient angle holds at
                 any rendered size. Do not switch them to `objectBoundingBox`: a stroke's bounding
                 box differs per path, and the ramp would come apart between hexagon and lines. -->
            <linearGradient :id="strokeId" x1="3" y1="2" x2="21" y2="22" gradientUnits="userSpaceOnUse">
                <stop offset="0" stop-color="#FFD24D" />
                <stop offset=".55" stop-color="#F7B01E" />
                <stop offset="1" stop-color="#E07C0A" />
            </linearGradient>
            <linearGradient :id="sparkId" x1="12.8" y1="13" x2="17.7" y2="18" gradientUnits="userSpaceOnUse">
                <stop offset="0" stop-color="#FFE694" />
                <stop offset="1" stop-color="#FBBF24" />
            </linearGradient>
        </defs>

        <!-- A regular pointy-top hexagon with 3.4 corners, solved for Lucide's padding rules rather
             than drawn: `docs/brand/generator` has the Python that solved it. -->
        <path
            d="M 10.3 2.781 A 3.4 3.4 0 0 1 13.7 2.781 L 19.133 5.919 A 3.4 3.4 0 0 1 20.833 8.863 L 20.833 15.137 A 3.4 3.4 0 0 1 19.133 18.081 L 13.7 21.219 A 3.4 3.4 0 0 1 10.3 21.219 L 4.867 18.081 A 3.4 3.4 0 0 1 3.167 15.137 L 3.167 8.863 A 3.4 3.4 0 0 1 4.867 5.919 L 10.3 2.781 Z"
        />

        <!-- Three lines of text, tapering, so the spark has somewhere to sit. -->
        <path d="M 6.797 8.463 H 16.4" />
        <path d="M 6.797 11.968 H 13.204" />
        <path d="M 6.797 15.474 H 10.502" />

        <!-- The spark, filled rather than stroked on purpose: at this size a stroked four-point star
             collapses into a blob, and the solid mass is what gives its brighter ramp something to
             hold. It is the one element in the mark not drawn with the pen. -->
        <path
            d="M 17.681 15.474 Q 15.716 15.959 15.231 17.924 Q 14.745 15.959 12.781 15.474 Q 14.745 14.989 15.231 13.024 Q 15.716 14.989 17.681 15.474 Z"
            :fill="`url(#${sparkId})`"
            stroke="none"
        />
    </svg>
</template>
