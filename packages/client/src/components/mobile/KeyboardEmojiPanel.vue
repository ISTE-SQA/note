<script setup lang="ts">
import type { Emoji } from "@note/editor-document/emoji";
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

const recentEmoji = computed(() =>
    table.value ? recent.value.flatMap((name) => table.value?.emojiNamed(name) ?? []) : []
);

const shown = computed(() => {
    const term = query.value.trim();
    if (term && table.value) {
        return table.value.searchEmoji(term, 120);
    }
    return all.value;
});

function pick(emoji: Emoji): void {
    remember(emoji.name);
    emit("pick", emoji.name);
}

/** The editor model's emoji as the grid draws them; the key is the name, which is what `pick` wants. */
function cells(emoji: Emoji[]): GridEmoji[] {
    return emoji.map((one) => ({ key: one.name, char: one.char, label: one.name.replace(/_/g, " ") }));
}

const sections = computed<GridSection[]>(() => {
    if (query.value.trim() !== "" || recentEmoji.value.length === 0) {
        return [{ emoji: cells(shown.value) }];
    }
    return [
        { title: "Recent", emoji: cells(recentEmoji.value) },
        { title: "All", emoji: cells(shown.value) }
    ];
});

const byName = computed(() => new Map(all.value.map((emoji) => [emoji.name, emoji])));

function picked(name: string): void {
    const emoji = byName.value.get(name) ?? table.value?.emojiNamed(name);
    if (emoji) {
        pick(emoji);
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
