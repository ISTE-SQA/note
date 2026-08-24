<script setup lang="ts">
import { canDrawEmoji, searchEmoji } from "../lib/emoji";
import { ScrollArea } from "@note/ui/scroll-area";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useTemplateRef } from "vue";

/**
 * Choosing a reaction: search at the top, sections under it, the emoji themselves in a grid.
 *
 * The first version of this offered thirteen line drawings — the ones `ReactionMark` had a picture for
 * — which is a picker that can express thirteen things in a product where the other end can express
 * thousands. RocketChat takes any emoji it knows, so this offers a real list of them (`emoji.ts`,
 * every name in it posted to a real server and accepted) and draws the characters themselves.
 *
 * **Anchored by its own bottom edge, not by a measured height.** The first version put itself at
 * `pointer.y - height - gap`, which meant measuring itself on mount — and a flex-wrapped grid measures
 * one height before its final layout and another after, so it settled sixty-six pixels above where it
 * meant to be, reading as a panel floating in the middle of nothing. `bottom` needs no measurement at
 * all: the panel's foot is a fixed distance above the button whatever it turns out to contain.
 */
const props = defineProps<{
    /** The button that opened this, in viewport coordinates. */
    at: { left: number; right: number; top: number; bottom: number };
    /** What this account has already reacted with, so those read as pressed. */
    mine: string[];
}>();

const emit = defineEmits<{ pick: [emoji: string]; close: [] }>();

const HEIGHT = 320;
const WIDTH = 296;
const GAP = 8;

const palette = useTemplateRef<HTMLElement>("palette");
const field = useTemplateRef<HTMLInputElement>("field");
const query = ref("");
/**
 * What to put on a button: the emoji, or its name where this machine has no glyph for it.
 *
 * Per emoji rather than per machine, because font coverage is per emoji — the box this was written on
 * draws `😀` and has nothing for `👍` (`canDrawEmoji`). A name is uglier than a face and is still
 * something a person can read, search for and press; an empty box is none of those.
 */
function label(char: string, shortcode: string): string {
    return canDrawEmoji(char) ? char : shortcode.replace(/^:|:$/g, "").replace(/_/g, " ");
}

function named(char: string): boolean {
    return !canDrawEmoji(char);
}
const sections = computed(() => searchEmoji(query.value));
const found = computed(() => sections.value.reduce((count, section) => count + section.emoji.length, 0));

/**
 * Above the button when there is room, below it when there is not — decided from the window, not from
 * the transcript, because the panel is `fixed` and the last message in a room is at the bottom of the
 * screen. Both edges are anchored so nothing here depends on how tall the contents turn out to be.
 */
const place = computed(() => {
    const room = props.at.top - GAP;
    const above = room >= HEIGHT + GAP;
    const right = Math.max(GAP, Math.min(window.innerWidth - props.at.right, window.innerWidth - WIDTH - GAP));
    return above
        ? { right: `${right}px`, bottom: `${window.innerHeight - props.at.top + GAP}px` }
        : { right: `${right}px`, top: `${props.at.bottom + GAP}px` };
});

onMounted(async () => {
    await nextTick();
    // Straight into the search box: the fast way to a reaction is to type two letters of its name,
    // and a picker that opens with the caret nowhere makes you reach for the mouse to start.
    field.value?.focus();
    // `composedPath`, not `target`: this lives in a shadow root, so a listener on the document is
    // handed the *host* element and a `contains` check from there closes the panel on the way down to
    // its own buttons. The editor's menu learnt this the hard way (`editor/menu.ts`).
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape, true);
});

onBeforeUnmount(() => {
    document.removeEventListener("pointerdown", outside, true);
    document.removeEventListener("keydown", escape, true);
});

function outside(event: Event): void {
    const element = palette.value;
    if (element && !event.composedPath().includes(element)) {
        emit("close");
    }
}

function escape(event: KeyboardEvent): void {
    if (event.key === "Escape") {
        event.stopPropagation();
        emit("close");
    }
}

/** Return in the search box takes the first thing found, which is what a search box should do. */
function takeFirst(): void {
    const first = sections.value[0]?.emoji[0];
    if (first) {
        emit("pick", first.shortcode);
    }
}

/**
 * One emoji in the picker.
 *
 * A character rather than an icon, and sized in `em` against a `leading-none` that gives it a square
 * to sit in: an emoji font draws well above and below the baseline, and a button sized in `rem` with
 * the inherited line height clips the tops of some and not others, which reads as a grid that
 * wobbles. Width and size are the caller's, because on a machine with no emoji font the names stand
 * in for the faces (`canDrawEmoji`) and a word needs a word's worth of room — pills across the grid
 * rather than squares in it.
 */
const EMOJI =
    "flex h-8 cursor-pointer items-center justify-center rounded-[calc(var(--radius)-4px)] " +
    "border border-transparent bg-transparent p-0 leading-none hover:bg-accent " +
    "data-[mine]:border-primary data-[mine]:bg-[color-mix(in_oklab,var(--primary)_15%,transparent)]";
</script>

<template>
    <div
        ref="palette"
        class="fixed z-40 flex w-[18.5rem] flex-col overflow-hidden rounded-lg border border-border bg-popover text-popover-foreground shadow-[0_10px_24px_-8px_rgb(0_0_0/35%)]"
        :style="{ ...place, blockSize: `${HEIGHT}px` }"
        role="dialog"
        aria-label="React with"
        data-slot="reaction-picker"
    >
        <div class="flex-none border-b border-border p-[0.4rem]">
            <input
                ref="field"
                v-model="query"
                class="note-focus-ring w-full rounded-md border border-border bg-background px-2 py-1 text-[0.8125rem] text-foreground outline-none"
                type="search"
                placeholder="Search reactions…"
                aria-label="Search reactions"
                data-slot="reaction-search"
                @keydown.enter.prevent="takeFirst"
            />
        </div>

        <!--
            The one scroller in here, and it is the component like every other one.

            This comment used to say the opposite — that a plugin cannot reach the shell's
            `ScrollArea`, being a shadow root of its own — and that was simply wrong, in a way that
            cost this plugin forty lines of restated scrollbar CSS and left a bar on screen that never
            faded. `@note/ui/styles.css` is compiled with `@source "./components/ui"`, so the
            component's utilities are already in the sheet the shell adopts into *every* plugin root,
            and three other plugins were importing it while this one explained why it could not.
        -->
        <ScrollArea class="min-h-0 flex-1" data-slot="reaction-scroll">
            <div class="p-[0.4rem]">
                <p v-if="found === 0" class="px-1 py-3 text-[0.8125rem] text-muted-foreground">
                    Nothing matches “{{ query }}”.
                </p>
                <template v-for="section in sections" :key="section.title">
                    <p
                        class="px-1 pt-1 pb-[0.15rem] text-[0.6875rem] font-semibold tracking-wide text-muted-foreground uppercase"
                    >
                        {{ section.title }}
                    </p>
                    <div class="flex flex-wrap gap-[0.1rem]">
                        <button
                            v-for="emoji in section.emoji"
                            :key="emoji.shortcode"
                            :class="[
                                EMOJI,
                                named(emoji.char)
                                    ? 'w-auto min-w-8 px-[0.4rem] text-[0.75rem] text-muted-foreground'
                                    : 'w-8 text-[1.1rem]'
                            ]"
                            type="button"
                            :data-mine="mine.includes(emoji.shortcode) || undefined"
                            :data-emoji="emoji.shortcode"
                            :data-tip="emoji.shortcode.replace(/^:|:$/g, '').replace(/_/g, ' ')"
                            :aria-label="emoji.shortcode.replace(/^:|:$/g, '').replace(/_/g, ' ')"
                            @click="emit('pick', emoji.shortcode)"
                        >
                            {{ label(emoji.char, emoji.shortcode) }}
                        </button>
                    </div>
                </template>
            </div>
        </ScrollArea>
    </div>
</template>
