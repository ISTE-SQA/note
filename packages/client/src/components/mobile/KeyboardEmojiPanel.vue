<script setup lang="ts">
import type { Emoji } from "@note/editor-document/emoji";
import { ScrollArea } from "@note/ui/scroll-area";
import { Loader2, Search } from "@lucide/vue";
import { computed, onMounted, ref, shallowRef } from "vue";

/**
 * The emoji panel in the keyboard's place (`MobileKeyboardBar.vue`): a search field, what was used
 * lately, and then every emoji in JoyPixels' order — faces first, flags last.
 *
 * A press inserts the shortcode, as `:ta` → 🎉 does, and leaves the panel up: emoji come in twos and
 * threes. The table is the editor model's, loaded the first time the panel opens rather than with the
 * shell, because it is several hundred kilobytes that most sessions never ask for.
 */

const emit = defineEmits<{ pick: [name: string] }>();

const RECENT_KEY = "note.keyboard.recent-emoji";
const RECENT_KEEP = 24;

const table = shallowRef<typeof import("@note/editor-document/emoji")>();
const all = shallowRef<Emoji[]>([]);
const query = ref("");
const recent = ref<string[]>(readRecent());

/** The first screenful is drawn at once and the rest a frame later, so the panel opens without a stall. */
const drawn = ref(160);

onMounted(async () => {
    const module = await import("@note/editor-document/emoji");
    table.value = module;
    all.value = module.pickerEmoji();
    requestAnimationFrame(() => {
        drawn.value = Number.POSITIVE_INFINITY;
    });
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
    return all.value.slice(0, drawn.value);
});

function pick(emoji: Emoji): void {
    remember(emoji.name);
    emit("pick", emoji.name);
}

const EMOJI =
    "flex aspect-square items-center justify-center rounded-lg text-[1.6rem] leading-none outline-none " +
    "[-webkit-tap-highlight-color:transparent] active:bg-accent";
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
        <ScrollArea class="min-h-0 flex-1">
            <div v-if="!table" class="flex justify-center py-6">
                <Loader2 class="size-4 animate-spin text-muted-foreground" />
            </div>
            <div v-else class="px-1.5 pb-2">
                <template v-if="!query.trim() && recentEmoji.length > 0">
                    <p
                        class="px-1.5 pt-2 pb-1 text-[0.6875rem] font-medium tracking-wide text-muted-foreground uppercase"
                    >
                        Recent
                    </p>
                    <div class="grid grid-cols-8">
                        <button
                            v-for="emoji in recentEmoji"
                            :key="`recent-${emoji.name}`"
                            type="button"
                            :class="EMOJI"
                            :aria-label="emoji.name.replace(/_/g, ' ')"
                            @mousedown.prevent
                            @click="pick(emoji)"
                        >
                            {{ emoji.char }}
                        </button>
                    </div>
                    <p
                        class="px-1.5 pt-2 pb-1 text-[0.6875rem] font-medium tracking-wide text-muted-foreground uppercase"
                    >
                        All
                    </p>
                </template>
                <p v-if="shown.length === 0" class="px-1.5 py-4 text-sm text-muted-foreground">
                    Nothing matches “{{ query }}”.
                </p>
                <div class="grid grid-cols-8" :class="!query.trim() && recentEmoji.length > 0 ? '' : 'pt-1.5'">
                    <button
                        v-for="emoji in shown"
                        :key="emoji.name"
                        type="button"
                        :class="EMOJI"
                        :aria-label="emoji.name.replace(/_/g, ' ')"
                        :data-emoji="emoji.name"
                        @mousedown.prevent
                        @click="pick(emoji)"
                    >
                        {{ emoji.char }}
                    </button>
                </div>
            </div>
        </ScrollArea>
    </div>
</template>
