<script setup lang="ts">
import type { Emoji } from "@note/editor-document/emoji";
import { ScrollArea } from "@note/ui/scroll-area";
import { Loader2, Search } from "@lucide/vue";
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef, watch } from "vue";

/**
 * The emoji panel in the keyboard's place (`MobileKeyboardBar.vue`): a search field, what was used
 * lately, and then every emoji in JoyPixels' order — faces first, flags last.
 *
 * A press inserts the shortcode, as `:ta` → 🎉 does, and leaves the panel up: emoji come in twos and
 * threes. The table is the editor model's, loaded the first time the panel opens rather than with the
 * shell, because it is several hundred kilobytes that most sessions never ask for, and drawn a screen
 * at a time (see `rows`).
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

/**
 * **Only the rows in view are drawn.** The whole table is some nineteen hundred emoji, and nineteen
 * hundred buttons is a stall on a phone every time the panel opens, for rows nobody scrolls to. So the
 * grid is laid out as rows of a fixed height — a heading, or eight emoji — whose positions are known
 * without drawing them, and only those within a screen of the scroll position are mounted, each placed
 * where it belongs in a box as tall as all of them.
 */
const COLUMNS = 8;
const HEADING = 28;
const ROW = 48;
const OVERSCAN = 2 * ROW * 4;

type Row =
    | { kind: "heading"; key: string; title: string; top: number }
    | { kind: "emoji"; key: string; emoji: Emoji[]; top: number };

const rows = computed(() => {
    const laid: Row[] = [];
    let top = 6;
    const heading = (title: string): void => {
        laid.push({ kind: "heading", key: `heading-${title}`, title, top });
        top += HEADING;
    };
    const grid = (emoji: Emoji[], prefix: string): void => {
        for (let index = 0; index < emoji.length; index += COLUMNS) {
            laid.push({ kind: "emoji", key: `${prefix}-${index}`, emoji: emoji.slice(index, index + COLUMNS), top });
            top += ROW;
        }
    };
    const searching = query.value.trim() !== "";
    if (!searching && recentEmoji.value.length > 0) {
        heading("Recent");
        grid(recentEmoji.value, "recent");
        heading("All");
    }
    grid(shown.value, searching ? "found" : "all");
    return { laid, height: top + 8 };
});

const root = useTemplateRef<HTMLElement>("root");
const scrollTop = ref(0);
const viewHeight = ref(0);
let viewport: HTMLElement | null = null;

const visible = computed(() => {
    const from = scrollTop.value - OVERSCAN;
    const to = scrollTop.value + viewHeight.value + OVERSCAN;
    return rows.value.laid.filter((row) => row.top + (row.kind === "heading" ? HEADING : ROW) > from && row.top < to);
});

function measure(): void {
    if (viewport) {
        scrollTop.value = viewport.scrollTop;
        viewHeight.value = viewport.clientHeight;
    }
}

let observer: ResizeObserver | undefined;
onMounted(() => {
    viewport = root.value?.querySelector<HTMLElement>("[data-slot=scroll-area-viewport]") ?? null;
    viewport?.addEventListener("scroll", measure, { passive: true });
    if (viewport) {
        observer = new ResizeObserver(measure);
        observer.observe(viewport);
    }
    measure();
});
onBeforeUnmount(() => {
    viewport?.removeEventListener("scroll", measure);
    observer?.disconnect();
});

/** A new search starts at the top of what it found. */
watch(query, () => {
    if (viewport) {
        viewport.scrollTop = 0;
    }
    measure();
});

const EMOJI =
    "flex h-12 items-center justify-center rounded-lg text-[1.6rem] leading-none outline-none " +
    "[-webkit-tap-highlight-color:transparent] active:bg-accent";
</script>

<template>
    <div ref="root" class="flex min-h-0 flex-1 flex-col" data-testid="keyboard-emoji-panel">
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
            <p v-else-if="shown.length === 0" class="px-3 py-4 text-sm text-muted-foreground">
                Nothing matches “{{ query }}”.
            </p>
            <div v-else class="relative" :style="{ height: `${rows.height}px` }" data-slot="emoji-rows">
                <template v-for="row in visible" :key="row.key">
                    <p
                        v-if="row.kind === 'heading'"
                        class="absolute inset-x-0 flex items-end px-3 pb-1 text-[0.6875rem] font-medium tracking-wide text-muted-foreground uppercase"
                        :style="{ top: `${row.top}px`, height: `${HEADING}px` }"
                    >
                        {{ row.title }}
                    </p>
                    <div
                        v-else
                        class="absolute inset-x-0 grid grid-cols-8 px-1.5"
                        :style="{ top: `${row.top}px`, height: `${ROW}px` }"
                    >
                        <button
                            v-for="emoji in row.emoji"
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
                </template>
            </div>
        </ScrollArea>
    </div>
</template>
