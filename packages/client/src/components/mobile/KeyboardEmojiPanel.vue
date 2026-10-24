<script setup lang="ts">
import type { Emoji } from "@note/editor-document/emoji";
import type { PictureEmoji } from "@note/editor-document/keyboard";
import { keyboardTarget } from "@/state/keyboard";
import { EmojiGrid, type GridEmoji, type GridSection } from "@note/ui/emoji-grid";
import { Loader2, Search } from "@lucide/vue";
import { computed, onMounted, ref, shallowRef } from "vue";

/**
 * The emoji panel in the keyboard's place (`MobileKeyboardBar.vue`): a search field, what was used
 * lately, and then every emoji in JoyPixels' order — faces first, flags last.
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

const RECENT_KEY = "note.keyboard.recent-emoji";
const RECENT_KEEP = 24;

const table = shallowRef<typeof import("@note/editor-document/emoji")>();
const all = shallowRef<Emoji[]>([]);
const query = ref("");
const recent = ref<string[]>(readRecent());

onMounted(async () => {
    const module = await import("@note/editor-document/emoji");
    table.value = module;
    all.value = module.pickerEmoji();
});

function readRecent(): string[] {
    try {
        const parsed: unknown = JSON.parse(window.localStorage.getItem(RECENT_KEY) ?? "[]");
        return Array.isArray(parsed) ? parsed.filter((name): name is string => typeof name === "string") : [];
    } catch {
        return [];
    }
}

function remember(name: string): void {
    recent.value = [name, ...recent.value.filter((other) => other !== name)].slice(0, RECENT_KEEP);
    try {
        window.localStorage.setItem(RECENT_KEY, JSON.stringify(recent.value));
    } catch {
        // A private window or blocked storage: the row of recent ones is a convenience, not a record.
    }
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
        ...(recentEmoji.value.length > 0 ? [{ title: "Recent", emoji: recentEmoji.value }] : []),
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
        <label class="flex h-11 shrink-0 items-center gap-2 border-b px-3">
            <Search class="size-4 shrink-0 opacity-50" aria-hidden="true" />
            <input
                v-model="query"
                type="search"
                enterkeyhint="search"
                class="min-w-0 flex-1 bg-transparent text-sm outline-hidden placeholder:text-muted-foreground"
                placeholder="Search emoji"
                aria-label="Search emoji"
                data-testid="keyboard-emoji-search"
            />
        </label>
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
