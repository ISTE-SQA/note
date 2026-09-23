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
    /**
     * The 36px face a two-line row draws instead of the 20px one beside a single line.
     *
     * A picture at 20px is an identifying colour and little else, which is enough when it is the only
     * thing in front of a name. A phone's row gives it two lines to stand against, and at that height
     * a 20px face reads as a bullet point — every chat application on a phone draws this at 36 to 48,
     * and it is the part of the row a thumb aims at.
     */
    large?: boolean;
}>();

/** Every measurement that moves between the two sizes, so a row picks a shape and not six classes. */
const shape = computed(() =>
    props.large
        ? {
              box: "size-9",
              radius: "rounded-[calc(var(--radius)-1px)]",
              initials: "text-[0.8125rem]",
              count: "text-[0.8125rem]",
              dot: "-right-[0.1rem] -bottom-[0.1rem] size-[0.6875rem]!"
          }
        : {
              box: "size-5",
              radius: "rounded-[calc(var(--radius)-5px)]",
              initials: "text-[0.5625rem]",
              count: "text-[0.625rem]",
              dot: "-right-[0.2rem] -bottom-[0.2rem] size-[0.5rem]!"
          }
);

const direct = computed(() => props.kind === "d");
const group = computed(() => direct.value && (props.others?.length ?? 0) > 1);
const handle = computed(() => props.others?.[0] ?? "");
const colours = computed(() => avatarColours(handle.value, props.name ?? ""));
</script>

<template>
    <span
        v-if="!direct"
        class="inline-flex flex-none items-center justify-center text-muted-foreground"
        :class="large ? 'size-9 rounded-[calc(var(--radius)-1px)] bg-muted [&>svg]:size-[1.15rem]' : 'w-5'"
    >
        <RoomMark :kind="kind" :discussion="discussion" />
    </span>
    <span v-else class="relative inline-flex flex-none" :class="shape.box" data-slot="room-face">
        <!-- A square with rounded corners, the transcript's shape at this size, so the same person looks
             the same in both columns. The initials sit underneath the picture, as they do there. -->
        <span
            v-if="group"
            class="flex size-full items-center justify-center bg-muted font-semibold text-muted-foreground tabular-nums"
            :class="[shape.radius, shape.count]"
            :aria-label="`${count || (others?.length ?? 0) + 1} people`"
            data-slot="room-count"
            >{{ count || (others?.length ?? 0) + 1 }}</span
        >
        <span
            v-else
            class="relative flex size-full items-center justify-center overflow-hidden font-semibold"
            :class="[shape.radius, shape.initials]"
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
        <StatusDot v-if="status" :status="status" class="absolute" :class="shape.dot" />
    </span>
</template>
