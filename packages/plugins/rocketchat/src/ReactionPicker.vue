<script setup lang="ts">
import ReactionMark from "./ReactionMark.vue";
import { onBeforeUnmount, onMounted, ref } from "vue";

/**
 * The little palette that opens from a message's ✚ — how a reaction gets *added* rather than joined.
 *
 * Until now a reaction could only be toggled where somebody else had already put one, which makes the
 * first reaction to anything impossible: the whole gesture was half there.
 *
 * **It offers what this client can draw, and nothing else.** `ReactionMark` renders about a dozen
 * shortcodes as line icons in the shell's own style and falls back to the *name* for the rest, because
 * a machine without a colour emoji font shows a row of hollow boxes and a reaction bar of hollow boxes
 * says three people felt something about this message. A picker with a thousand emoji in it would
 * therefore be a picker whose choices mostly arrive as the word "sob". These are the ones that arrive
 * as a picture — and each one is drawn here by the very component that will draw it in the transcript,
 * so what you press is what you get. Reactions from other clients still show, whatever they are.
 *
 * Fixed to the viewport, like the editor's format bar and for the same reason: the transcript is a
 * scroller, and a palette positioned inside it is clipped by it.
 */
const props = defineProps<{
    /** Where the button that opened this is, in viewport coordinates. */
    at: { x: number; y: number };
    /** What this account has already reacted with, so those read as pressed. */
    mine: string[];
}>();

const emit = defineEmits<{ pick: [emoji: string]; close: [] }>();

/** The shortcodes `ReactionMark` has a drawing for, in the order people reach for them. */
const OFFERED = [
    ":+1:",
    ":-1:",
    ":heart:",
    ":fire:",
    ":tada:",
    ":rocket:",
    ":eyes:",
    ":white_check_mark:",
    ":x:",
    ":warning:",
    ":smile:",
    ":thinking:",
    ":bug:"
];

const palette = ref<HTMLElement>();
const place = ref({ left: props.at.x, top: props.at.y });

onMounted(() => {
    const element = palette.value;
    if (element) {
        const box = element.getBoundingClientRect();
        // Above the button and nudged back inside the window — the same rule the format bar follows,
        // and the same reason: the thing that opened it is often the last row on the screen.
        place.value = {
            left: Math.max(8, Math.min(props.at.x - box.width / 2, window.innerWidth - box.width - 8)),
            top: props.at.y - box.height - 8 < 8 ? props.at.y + 24 : props.at.y - box.height - 8
        };
        element.querySelector("button")?.focus();
    }
    // `composedPath`, not `target`: this lives in a shadow root, so a listener on the document is
    // handed the *host* element and a `contains` check from there closes the palette on the way down
    // to its own buttons. The editor's menu learnt this the hard way (`editor/menu.ts`).
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape, true);
});

onBeforeUnmount(() => {
    document.removeEventListener("pointerdown", outside, true);
    document.removeEventListener("keydown", escape, true);
});

function outside(event: Event): void {
    if (!event.composedPath().includes(palette.value as EventTarget)) {
        emit("close");
    }
}

function escape(event: KeyboardEvent): void {
    if (event.key === "Escape") {
        emit("close");
    }
}
</script>

<template>
    <div
        ref="palette"
        class="fixed z-40 flex max-w-[15rem] flex-wrap gap-[0.15rem] rounded-lg border border-border bg-popover p-[0.3rem] text-popover-foreground shadow-[0_10px_24px_-8px_rgb(0_0_0/25%)]"
        :style="{ left: `${place.left}px`, top: `${place.top}px` }"
        role="menu"
        aria-label="React with"
        data-slot="reaction-picker"
    >
        <button
            v-for="emoji in OFFERED"
            :key="emoji"
            class="group/reaction flex size-7 cursor-pointer items-center justify-center rounded-md border border-transparent bg-transparent hover:bg-accent data-[mine]:border-primary"
            type="button"
            role="menuitem"
            :data-mine="mine.includes(emoji) || undefined"
            :data-emoji="emoji"
            @click="emit('pick', emoji)"
        >
            <ReactionMark :emoji="emoji" />
        </button>
    </div>
</template>
