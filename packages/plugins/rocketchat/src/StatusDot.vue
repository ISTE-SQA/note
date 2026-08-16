<script setup lang="ts">
import { computed } from "vue";

/**
 * The dot beside a face: online, away, busy, offline — RocketChat's own four, drawn the way its own
 * client draws them, because a person who knows what a hollow circle means there should not have to
 * learn a second vocabulary here.
 *
 * Colour is not the only difference. Offline is a *ring* rather than a disc, so the state that means
 * "not here" is legible without colour at all — on a monochrome display, and to the eight percent of
 * men who would otherwise be told green and red apart by nothing else.
 */
const props = withDefaults(
    defineProps<{
        status?: string;
        /** `sm` rides on an avatar in a transcript; `md` sits beside a name on a profile. */
        size?: "sm" | "md";
        /** The colour the dot is cut out of, so it reads as a badge on a face rather than a smudge. */
        ring?: boolean;
    }>(),
    { status: "offline", size: "sm", ring: true }
);

const known = computed(() =>
    props.status === "online" || props.status === "away" || props.status === "busy" ? props.status : "offline"
);

const label = computed(
    () => ({ online: "Online", away: "Away", busy: "Busy", offline: "Offline" })[known.value] ?? "Offline"
);

const paint = computed(
    () =>
        ({
            online: "bg-[#2de0a5]",
            away: "bg-[#ffd21e]",
            busy: "bg-[#f5455c]",
            // A ring, not a disc: see above. Filled with the ground colour rather than left
            // transparent — this badge is usually sitting on a photograph, and a hollow one shows
            // somebody's chin through the middle of it.
            offline: "border-[1.5px] border-muted-foreground bg-background"
        })[known.value]
);
</script>

<template>
    <span
        :class="[
            'inline-block shrink-0 rounded-full',
            size === 'sm' ? 'size-[0.6rem]' : 'size-[0.7rem]',
            ring && 'outline-2 outline-background',
            paint
        ]"
        :title="label"
        :aria-label="label"
        role="img"
        data-slot="chat-status-dot"
        :data-status="known"
    ></span>
</template>
