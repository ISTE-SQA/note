<script setup lang="ts">
import { ScrollArea } from "@note/ui/scroll-area";
import { cn } from "@note/ui/lib/utils";
import { computed, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from "vue";
import type { GridEmoji, GridSection } from "./index";

/**
 * **The emoji grid**: sections of emoji in rows of eight, scrolled in a `ScrollArea`, with only the
 * rows in view drawn.
 *
 * One component for every place a person picks an emoji — the phone's keyboard panel in a document
 * and a chat reaction, on a phone sheet or in a desktop popover — so they look and work alike. It used
 * to be two: the keyboard panel's 48px squares in an eight-column grid, and the chat's 32px buttons in
 * a wrapping row, which on a phone were a size too small to hit with a thumb and visibly not the same
 * picker as the one a document offers. What differs between the places is only *what* is offered (a
 * document writes any shortcode the editor model knows, a reaction only names RocketChat accepts),
 * so the caller hands over the sections and gets the picked `key` back.
 *
 * **Only the rows in view are drawn.** A full table is nearly two thousand emoji, and two thousand
 * buttons is a stall on a phone every time the grid opens, for rows nobody scrolls to. Rows have a
 * fixed height — a heading, or eight emoji — so their positions are known without drawing them, and
 * only those within a screen of the scroll position are mounted, each placed where it belongs in a
 * box as tall as all of them.
 *
 * `size` is the one thing the place decides: `touch` is the phone's — the keyboard's own key height —
 * and `compact` is a pointer's, for the desktop's popover.
 */

const props = withDefaults(
    defineProps<{
        sections: GridSection[];
        /** Keys drawn as pressed — the reactions this account has already made. */
        mine?: readonly string[];
        size?: "touch" | "compact";
        /** Scrolled back to the top whenever this changes: a new search starts at its first result. */
        scrollKey?: string;
    }>(),
    { mine: () => [], size: "touch", scrollKey: "" }
);

const emit = defineEmits<{ pick: [key: string] }>();

const COLUMNS = 8;
const HEADING = 28;
const row = computed(() => (props.size === "touch" ? 48 : 34));
const overscan = computed(() => 8 * row.value);

type Row =
    | { kind: "heading"; key: string; title: string; top: number }
    | { kind: "emoji"; key: string; emoji: GridEmoji[]; top: number };

const rows = computed(() => {
    const laid: Row[] = [];
    let top = 6;
    props.sections.forEach((section, index) => {
        if (section.emoji.length === 0) {
            return;
        }
        if (section.title) {
            laid.push({ kind: "heading", key: `heading-${index}-${section.title}`, title: section.title, top });
            top += HEADING;
        }
        for (let at = 0; at < section.emoji.length; at += COLUMNS) {
            laid.push({ kind: "emoji", key: `${index}-${at}`, emoji: section.emoji.slice(at, at + COLUMNS), top });
            top += row.value;
        }
    });
    return { laid, height: top + 8 };
});

const empty = computed(() => rows.value.laid.length === 0);

const root = useTemplateRef<HTMLElement>("root");
const scrollTop = ref(0);
const viewHeight = ref(0);
let viewport: HTMLElement | null = null;

const visible = computed(() => {
    const from = scrollTop.value - overscan.value;
    const to = scrollTop.value + viewHeight.value + overscan.value;
    return rows.value.laid.filter(
        (laid) => laid.top + (laid.kind === "heading" ? HEADING : row.value) > from && laid.top < to
    );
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

watch(
    () => props.scrollKey,
    () => {
        if (viewport) {
            viewport.scrollTop = 0;
        }
        measure();
    }
);

/**
 * A character rather than an icon, in a square of its own with `leading-none`: an emoji font draws
 * well above and below the baseline, and the inherited line height clips the tops of some and not
 * others. A name — where the font has no glyph — is small and truncated to stay in its cell.
 */
const BUTTON =
    "flex min-w-0 items-center justify-center rounded-lg border border-transparent leading-none outline-none " +
    "[-webkit-tap-highlight-color:transparent] active:bg-accent focus-visible:ring-3 focus-visible:ring-ring/50 " +
    "data-[mine]:border-primary data-[mine]:bg-[color-mix(in_oklab,var(--primary)_15%,transparent)]";
</script>

<template>
    <div ref="root" class="flex min-h-0 flex-1 flex-col" data-slot="emoji-grid">
        <ScrollArea class="min-h-0 flex-1">
            <slot v-if="empty" name="empty" />
            <div v-else class="relative" :style="{ height: `${rows.height}px` }" data-slot="emoji-rows">
                <template v-for="laid in visible" :key="laid.key">
                    <p
                        v-if="laid.kind === 'heading'"
                        class="absolute inset-x-0 flex items-end px-3 pb-1 text-[0.6875rem] font-medium tracking-wide text-muted-foreground uppercase"
                        :style="{ top: `${laid.top}px`, height: `${HEADING}px` }"
                    >
                        {{ laid.title }}
                    </p>
                    <div
                        v-else
                        class="absolute inset-x-0 grid grid-cols-8 px-1.5"
                        :style="{ top: `${laid.top}px`, height: `${row}px` }"
                    >
                        <button
                            v-for="emoji in laid.emoji"
                            :key="emoji.key"
                            type="button"
                            :class="
                                cn(
                                    BUTTON,
                                    emoji.named && !emoji.src
                                        ? 'truncate px-0.5 text-[0.625rem] text-muted-foreground'
                                        : size === 'touch'
                                          ? 'text-[1.6rem]'
                                          : 'text-[1.25rem] hover:bg-accent'
                                )
                            "
                            :aria-label="emoji.label"
                            :title="size === 'compact' ? emoji.label : undefined"
                            :data-emoji="emoji.key"
                            :data-mine="mine.includes(emoji.key) || undefined"
                            @mousedown.prevent
                            @click="emit('pick', emoji.key)"
                        >
                            <img
                                v-if="emoji.src"
                                :src="emoji.src"
                                alt=""
                                draggable="false"
                                decoding="async"
                                :class="size === 'touch' ? 'size-8' : 'size-6'"
                                class="pointer-events-none object-contain"
                            />
                            <template v-else>{{ emoji.named ? emoji.label : emoji.char }}</template>
                        </button>
                    </div>
                </template>
            </div>
        </ScrollArea>
    </div>
</template>
