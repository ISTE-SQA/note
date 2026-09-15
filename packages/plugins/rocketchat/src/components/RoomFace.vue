<script setup lang="ts">
import RoomMark from "./RoomMark.vue";
import StatusDot from "./StatusDot.vue";
import { avatarColours, initialsOf } from "../lib/avatar";
import { faceBackground, pictureLoaded } from "../lib/face";
import { computed } from "vue";

/**
 * What stands in front of a room's name in the rail.
 *
 * A channel is a kind of place, so it keeps its mark — `#`, the padlock, `↳`. A direct message is a
 * **person**, and people are recognised by their face long before their name is read, which is why
 * every chat client draws one there: the face, with the same status dot it wears in the transcript.
 * A direct message with several people has no one face to draw, so it shows how many there are, and
 * the dot says whether any of them is around.
 */
const props = defineProps<{
    /** `c` public, `p` private, `d` direct. */
    kind: string;
    discussion?: boolean;
    /** For a direct message: the other people in it, by handle — never this account. */
    others?: string[];
    /** For a direct message with several people: how many, this account included. */
    count?: number;
    /** For a direct message with one other person: their face, their name and their status. */
    avatarUrl?: string;
    name?: string;
    status?: string;
}>();

const direct = computed(() => props.kind === "d");
const group = computed(() => direct.value && (props.others?.length ?? 0) > 1);
const handle = computed(() => props.others?.[0] ?? "");
const colours = computed(() => avatarColours(handle.value, props.name ?? ""));
</script>

<template>
    <span v-if="!direct" class="inline-flex w-5 flex-none items-center justify-center text-muted-foreground">
        <RoomMark :kind="kind" :discussion="discussion" />
    </span>
    <span v-else class="relative inline-flex size-5 flex-none" data-slot="room-face">
        <!-- A square with rounded corners, the transcript's shape at this size, so the same person looks
             the same in both columns. The initials sit underneath the picture, as they do there. -->
        <span
            v-if="group"
            class="flex size-full items-center justify-center rounded-[calc(var(--radius)-5px)] bg-muted text-[0.625rem] font-semibold text-muted-foreground tabular-nums"
            :aria-label="`${count || (others?.length ?? 0) + 1} people`"
            data-slot="room-count"
            >{{ count || (others?.length ?? 0) + 1 }}</span
        >
        <span
            v-else
            class="relative flex size-full items-center justify-center overflow-hidden rounded-[calc(var(--radius)-5px)] text-[0.5625rem] font-semibold"
            :style="{ background: faceBackground(avatarUrl, colours.background), color: colours.foreground }"
        >
            <span aria-hidden="true">{{ initialsOf(name ?? "", handle) }}</span>
            <img
                v-if="avatarUrl"
                class="absolute inset-0 size-full object-cover"
                :src="avatarUrl"
                alt=""
                @load="pictureLoaded(avatarUrl)"
            />
        </span>
        <StatusDot v-if="status" :status="status" class="absolute -right-[0.2rem] -bottom-[0.2rem] size-[0.5rem]!" />
    </span>
</template>
