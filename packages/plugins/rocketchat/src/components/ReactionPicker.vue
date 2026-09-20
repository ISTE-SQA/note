<script setup lang="ts">
import { canDrawEmoji, searchEmoji } from "../lib/emoji";
import { frequentReactions } from "../lib/frequent";
import { PopoverContent } from "@note/ui/popover";
import { ScrollArea } from "@note/ui/scroll-area";
import { computed, ref, useTemplateRef } from "vue";

/**
 * Choosing a reaction: search at the top, sections under it, the emoji themselves in a grid.
 *
 * The first version of this offered thirteen line drawings — the ones `ReactionMark` had a picture for
 * — which is a picker that can express thirteen things in a product where the other end can express
 * thousands. RocketChat takes any emoji it knows, so this offers a real list of them (`emoji.ts`,
 * every name in it posted to a real server and accepted) and draws the characters themselves.
 *
 * **This is a `PopoverContent`, so it is not positioned here at all.** It used to be: `fixed`, with a
 * viewport rectangle passed down from the button that opened it, a `place` computed that chose above
 * or below from the room left in the window, a manual clamp against the right-hand edge, and two
 * capture-phase document listeners for Escape and for a pointer landing outside. Eighty lines, and
 * every one of them is something reka does — `side`/`align` with floating-ui's flip and shift, and a
 * dismissable layer that already knows about shadow roots and about being one of several open at
 * once. The header used to explain that the panel anchors its own *bottom* edge so it would not have
 * to measure a flex-wrapped grid that reports one height before its final layout and another after;
 * floating-ui measures after layout and repositions on resize, so the problem it was working around
 * is not there to work around.
 *
 * The one thing that did not come for free is the caret. reka focuses the panel itself on open, and
 * the fast way to a reaction is to type two letters of its name, so `open-auto-focus` is prevented and
 * the search box is focused instead.
 */
const props = defineProps<{
    /** What this account has already reacted with, so those read as pressed. */
    mine: string[];
}>();

const emit = defineEmits<{ pick: [emoji: string] }>();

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
/**
 * What this person actually reacts with, above everything else (`frequent.ts`).
 *
 * Only while nothing has been typed. A search is somebody naming what they want, and a row of
 * favourites above the answer is the picker ignoring the question — the results are the whole of what
 * a search should show, in the order the search decided.
 *
 * Read once, when the panel is built. It is a popover, so it is built every time it is opened, and a
 * list that reshuffled itself under the pointer between a person deciding and clicking would be worse
 * than one that is a moment out of date.
 */
const frequent = frequentReactions();
const sections = computed(() => {
    const found = searchEmoji(query.value);
    return query.value.trim() || frequent.length === 0
        ? found
        : [{ title: "Frequently used", emoji: frequent }, ...found];
});
const found = computed(() => sections.value.reduce((count, section) => count + section.emoji.length, 0));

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
    <PopoverContent
        class="flex h-80 w-[18.5rem] flex-col overflow-hidden p-0"
        side="top"
        align="end"
        aria-label="React with"
        data-slot="reaction-picker"
        @open-auto-focus.prevent="field?.focus()"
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
                            :data-mine="props.mine.includes(emoji.shortcode) || undefined"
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
    </PopoverContent>
</template>
