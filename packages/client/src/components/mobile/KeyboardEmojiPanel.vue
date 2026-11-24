<script setup lang="ts">
import type { Emoji } from "@note/editor-document/emoji";
import type { PictureEmoji } from "@note/editor-document/keyboard";
import { keyboardTarget } from "@/state/keyboard";
import { EmojiGrid, type GridEmoji, type GridSection } from "@note/ui/emoji-grid";
import { Loader2 } from "@lucide/vue";
import KeyboardPanelSearch from "@/components/mobile/KeyboardPanelSearch.vue";
import { computed, onMounted, ref, shallowRef } from "vue";

/**
 * The emoji panel in the keyboard's place (`MobileKeyboardBar.vue`): a search field, what is used
 * most, and then every emoji in JoyPixels' order — faces first, flags last.
 *
 * A press inserts the shortcode, as `:ta` → 🎉 does, and leaves the panel up: emoji come in twos and
 * threes. The table is the editor model's, loaded the first time the panel opens rather than with the
 * shell, because it is several hundred kilobytes that most sessions never ask for, and drawn a screen
 * at a time by the grid every emoji picker shares (`EmojiGrid`), the chat's reactions included.
 *
 * An editor whose host has emoji of its own — a chat server's custom ones — hands them over with
 * itself (`KeyboardTarget.pictureEmoji`): a section of their own above the rest, and first in a search,
 * as the reaction picker has them.
 */

const emit = defineEmits<{ pick: [name: string] }>();

/** How many of the most used the panel shows above the rest. */
const RECENT_KEEP = 24;

const table = shallowRef<typeof import("@note/editor-document/emoji")>();
const all = shallowRef<Emoji[]>([]);
const query = ref("");
/** Most used first, from the record every emoji picker shares (`emojiUse`): reactions and `:` picks count. */
const recent = ref<string[]>([]);

onMounted(async () => {
    const module = await import("@note/editor-document/emoji");
    table.value = module;
    all.value = module.pickerEmoji();
    recent.value = module.emojiUse.ranked().slice(0, RECENT_KEEP);
});

/** Counts a press as a use. The row is left as it was until the panel opens again, so it does not jump. */
function remember(name: string): void {
    table.value?.emojiUse.remember(name);
}

/** The host's own emoji, all of them: none in a document, the server's in a chat composer. */
const custom = computed<PictureEmoji[]>(() => keyboardTarget.value?.pictureEmoji?.("") ?? []);
const customByName = computed(() => new Map(custom.value.map((emoji) => [emoji.name, emoji])));

// A custom one used in a chat is left out here in a document, where nothing draws it.
const recentEmoji = computed(() =>
    table.value
        ? recent.value.flatMap((name) => {
              const standard = table.value?.emojiNamed(name);
              if (standard) {
                  return [cell(standard)];
              }
              const own = customByName.value.get(name);
              return own ? [pictureCell(own)] : [];
          })
        : []
);

const shown = computed(() => {
    const term = query.value.trim();
    if (term && table.value) {
        return table.value.searchEmoji(term, 120);
    }
    return all.value;
});

const shownCustom = computed<PictureEmoji[]>(() => {
    const term = query.value.trim();
    return term ? (keyboardTarget.value?.pictureEmoji?.(term) ?? []) : custom.value;
});

/** The editor model's emoji as the grid draws it; the key is the name, which is what `pick` wants. */
function cell(emoji: Emoji): GridEmoji {
    return { key: emoji.name, char: emoji.char, label: emoji.name.replace(/_/g, " ") };
}

function pictureCell(emoji: PictureEmoji): GridEmoji {
    return { key: emoji.name, char: "", label: emoji.name.replace(/_/g, " "), src: emoji.src };
}

const sections = computed<GridSection[]>(() => {
    const own = shownCustom.value.map(pictureCell);
    const standard = shown.value.map(cell);
    if (query.value.trim() !== "") {
        return [{ emoji: [...own, ...standard] }];
    }
    const before: GridSection[] = [
        ...(recentEmoji.value.length > 0 ? [{ title: "Frequently used", emoji: recentEmoji.value }] : []),
        ...(own.length > 0 ? [{ title: "Custom", emoji: own }] : [])
    ];
    return before.length === 0 ? [{ emoji: standard }] : [...before, { title: "All", emoji: standard }];
});

const byName = computed(() => new Map(all.value.map((emoji) => [emoji.name, emoji])));

function picked(name: string): void {
    const known =
        byName.value.has(name) ||
        table.value?.emojiNamed(name) !== undefined ||
        customByName.value.has(name) ||
        shownCustom.value.some((emoji) => emoji.name === name);
    if (known) {
        remember(name);
        emit("pick", name);
    }
}
</script>

<template>
    <div class="flex min-h-0 flex-1 flex-col" data-testid="keyboard-emoji-panel">
        <KeyboardPanelSearch v-model="query" label="Search emoji" testid="keyboard-emoji-search" />
        <div v-if="!table" class="flex justify-center py-6">
            <Loader2 class="size-4 animate-spin text-muted-foreground" />
        </div>
        <EmojiGrid v-else :sections="sections" :scroll-key="query" @pick="picked">
            <template #empty>
                <p class="px-3 py-4 text-sm text-muted-foreground">Nothing matches “{{ query }}”.</p>
            </template>
        </EmojiGrid>
    </div>
</template>
