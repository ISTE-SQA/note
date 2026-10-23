<script setup lang="ts">
import { canDrawEmoji, searchEmoji, type EmojiSection } from "../lib/emoji";
import { searchCustomEmoji, useCustomEmoji } from "../lib/custom-emoji";
import { frequentReactions } from "../lib/frequent";
import { EmojiGrid, type GridSection } from "@note/ui/emoji-grid";
import { computed, ref, useTemplateRef } from "vue";

/**
 * Choosing a reaction: search at the top, sections under it, the emoji themselves in a grid.
 *
 * The first version of this offered thirteen line drawings — the ones `ReactionMark` had a picture for
 * — which is a picker that can express thirteen things in a product where the other end can express
 * thousands. RocketChat takes any emoji it knows, so this offers a real list of them (`emoji.ts`,
 * every name in it posted to a real server and accepted) and draws the characters themselves.
 *
 * **The grid and not the panel around it.** It is drawn in two places that have nothing else in
 * common: `ReactionPicker`, which is the popover the hover toolbar's smiley opens on a desktop, and
 * `MessageSheet`, which is the bottom sheet a long press opens on a phone — where a 300px popover
 * floating over a sheet is not a shape a phone has. Both need the same search, the same sections, the
 * same font-coverage fallback and the same frequently-used row, and none of that is about being a
 * popover.
 */
withDefaults(
    defineProps<{
        /** What this account has already reacted with, so those read as pressed. */
        mine: string[];
        /**
         * The phone's sheet: the same cells as the keyboard's emoji panel in a document, so the two
         * pickers on a phone are one picker. The desktop's popover keeps a pointer's size.
         */
        touch?: boolean;
    }>(),
    { touch: false }
);

const emit = defineEmits<{ pick: [emoji: string] }>();

const field = useTemplateRef<HTMLInputElement>("field");
const query = ref("");

/** Focuses the search box. The caller decides when — a popover on open, a sheet never (see below). */
defineExpose({ focus: (): void => field.value?.focus() });

/**
 * What this person actually reacts with, above everything else (`frequent.ts`).
 *
 * Only while nothing has been typed. A search is somebody naming what they want, and a row of
 * favourites above the answer is the picker ignoring the question — the results are the whole of what
 * a search should show, in the order the search decided.
 *
 * Read once, when the grid is built. Both its callers build it fresh each time they open, and a list
 * that reshuffled itself under the pointer between a person deciding and pressing would be worse than
 * one that is a moment out of date.
 */
const custom = useCustomEmoji();
const frequent = frequentReactions(undefined, (shortcode) => {
    const name = custom.value.canonical(shortcode);
    return name ? { shortcode: name, char: "" } : undefined;
});
/**
 * The server's own emoji (`custom-emoji.ts`), found by name and by alias, in a section of their own
 * just under the frequently used ones: they are what this server has and no other client offers, and
 * at the bottom of two hundred standard faces nobody would scroll to them.
 */
const customSection = computed<EmojiSection | undefined>(() => {
    const found = searchCustomEmoji(custom.value.list, query.value);
    return found.length > 0
        ? {
              title: "Custom",
              emoji: found.map((emoji) => ({
                  shortcode: `:${emoji.name}:`,
                  char: "",
                  keywords: emoji.aliases.join(" ")
              }))
          }
        : undefined;
});
const sections = computed(() => {
    const found = searchEmoji(query.value);
    const own = customSection.value;
    const all = own ? [own, ...found] : found;
    return query.value.trim() || frequent.length === 0 ? all : [{ title: "Frequently used", emoji: frequent }, ...all];
});
/**
 * The sections as the shared grid draws them (`EmojiGrid`). Where this machine has no glyph for an
 * emoji the name stands in (`canDrawEmoji`) — per emoji rather than per machine, because font coverage
 * is per emoji: the box this was written on draws `😀` and has nothing for `👍`. A name is uglier than
 * a face and is still something a person can read, search for and press; an empty box is none of those.
 */
const gridSections = computed<GridSection[]>(() =>
    sections.value.map((section) => ({
        title: section.title,
        emoji: section.emoji.map((emoji) => {
            const src = emoji.char ? undefined : custom.value.url(emoji.shortcode);
            return {
                key: emoji.shortcode,
                char: emoji.char,
                label: emoji.shortcode.replace(/^:|:$/g, "").replace(/_/g, " "),
                named: !src && !canDrawEmoji(emoji.char),
                ...(src ? { src } : {})
            };
        })
    }))
);

/** Return in the search box takes the first thing found, which is what a search box should do. */
function takeFirst(): void {
    const first = sections.value[0]?.emoji[0];
    if (first) {
        emit("pick", first.shortcode);
    }
}
</script>

<template>
    <div class="flex min-h-0 flex-1 flex-col overflow-hidden">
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

        <EmojiGrid
            :sections="gridSections"
            :mine="mine"
            :size="touch ? 'touch' : 'compact'"
            :scroll-key="query"
            data-slot="reaction-scroll"
            @pick="(shortcode) => emit('pick', shortcode)"
        >
            <template #empty>
                <p class="px-3 py-3 text-[0.8125rem] text-muted-foreground">Nothing matches “{{ query }}”.</p>
            </template>
        </EmojiGrid>
    </div>
</template>
