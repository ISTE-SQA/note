<script setup lang="ts">
import { vTooltip } from "@/state/tooltip";
import { iconNames, iconsReady, resolveIcon } from "@/components/sidebar/icons";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@note/ui/dialog";
import { Input } from "@note/ui/input";
import { ScrollArea } from "@note/ui/scroll-area";
import { cn } from "@note/ui/lib/utils";
import { Ban } from "@lucide/vue";
import { useIntersectionObserver } from "@vueuse/core";
import { computed, ref, useTemplateRef, watch, type ComponentPublicInstance } from "vue";

/**
 * The icon grid, for anything the shell lets a person put an icon on: a workspace, a folder, any
 * container at all.
 *
 * It lived under `rail/` while a workspace was the only thing with a custom icon. Nothing about it
 * was ever workspace-specific — an icon is a lucide *name* on the wire for a container exactly as it
 * is for a view group, and both resolve through `sidebar/icons.ts`, the one registry the shell has.
 *
 * **The whole set is here**, read from lucide's own index rather than from a list kept by hand: a
 * shortlist is a guess about what somebody will want to call their workspace, and being wrong about
 * that means the icon they had in mind is not offered at all. The shortlist survives as what the grid
 * *opens* on, because scrolling alphabetically from "a-arrow-down" is not a way to choose an icon
 * either — it is a starting point above the rest, and typing searches everything.
 *
 * The full grid grows as it is scrolled ({@link limit}). Mounting seventeen hundred SVG components at
 * once is a visible pause on the dialog opening, spent on rows nobody has looked at yet.
 */
/** `subject` names what is being changed, for the sentence under the title. */
const props = defineProps<{ open: boolean; icon: string | null; subject?: string }>();
const emit = defineEmits<{ "update:open": [value: boolean]; select: [icon: string | null] }>();

/**
 * What the grid opens on: the kinds of work a saved layout tends to be named after, in an order a
 * human can scan rather than in alphabetical order. Everything else is below it, and the filter
 * searches all of them.
 */
const suggested = [
    "house",
    "folder",
    "file-text",
    "notebook",
    "bookmark",
    "star",
    "heart",
    "flame",
    "zap",
    "rocket",
    "leaf",
    "tree-pine",
    "coffee",
    "palette",
    "music",
    "image",
    "video",
    "camera",
    "mic",
    "headphones",
    "map",
    "compass",
    "globe",
    "plane",
    "car",
    "bike",
    "ship",
    "anchor",
    "sun",
    "moon",
    "cloud",
    "umbrella",
    "snowflake",
    "calendar",
    "clock",
    "mail",
    "inbox",
    "send",
    "message-square",
    "phone",
    "users",
    "briefcase",
    "building-2",
    "graduation-cap",
    "shopping-cart",
    "credit-card",
    "chart-bar",
    "activity",
    "database",
    "code",
    "terminal",
    "bug",
    "wrench",
    "beaker",
    "lock",
    "shield",
    "archive",
    "tag",
    "link",
    "paperclip",
    "layers",
    "square-stack",
    "layout-grid",
    "table",
    "search",
    "settings-2"
];

const term = ref("");

/** How many of the full grid are mounted. Reset with the dialog, grown by scrolling to the end. */
const page = 160;
const limit = ref(page);

/** Every name lucide has, once the icon chunk has landed. Empty before that, and the grid waits. */
const all = ref<string[]>([]);

watch(
    () => props.open,
    (isOpen) => {
        if (isOpen) {
            term.value = "";
            limit.value = page;
            // The icon set is a lazy chunk, and this is the one place that needs to know what is *in*
            // it rather than to draw one from it — so it waits rather than rendering the fallback.
            void iconsReady().then(() => {
                all.value = iconNames();
            });
        }
    },
    { immediate: true }
);

const needle = computed(() => term.value.trim().toLowerCase());

/** The shortlist, minus anything the filter excludes. Absent entirely once something is typed. */
const opening = computed(() => (needle.value === "" ? suggested : []));

/**
 * Everything else, in name order — with the shortlist taken out of it when it is being shown above,
 * so that no icon appears twice in one grid.
 */
const rest = computed(() => {
    const shortlist = new Set(opening.value);
    return all.value.filter((name) => !shortlist.has(name) && name.includes(needle.value));
});

const shown = computed(() => rest.value.slice(0, limit.value));

/**
 * Reaching the end of the grid asks for more of it, the same way the start page's results do — and
 * `root` is the dialog's own scroller for the same reason it is there: this list is inside a box, and
 * a box is not the window.
 */
const area = useTemplateRef<ComponentPublicInstance>("area");
const sentinel = useTemplateRef<HTMLElement>("sentinel");

const scroller = computed(() => {
    const root = area.value?.$el as HTMLElement | undefined;
    return (root?.querySelector("[data-slot=scroll-area-viewport]") as HTMLElement | null) ?? null;
});

useIntersectionObserver(
    sentinel,
    ([entry]) => {
        if (entry?.isIntersecting && limit.value < rest.value.length) {
            limit.value += page;
        }
    },
    { root: scroller, rootMargin: "300px" }
);

/** One tile's classes; the two grids differ in what they hold, not in how they look. */
function tile(name: string): string {
    return cn(
        "flex size-9 items-center justify-center rounded-md",
        "hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent",
        props.icon === name && "bg-primary text-primary-foreground"
    );
}

/** `file-text` reads better as "File text" under a 2.25rem tile. */
function label(name: string): string {
    const words = name.replace(/[^a-zA-Z0-9]+/g, " ").trim();
    return words.charAt(0).toUpperCase() + words.slice(1);
}

function choose(name: string | null): void {
    emit("select", name);
    emit("update:open", false);
}
</script>

<template>
    <Dialog :open="open" @update:open="emit('update:open', $event)">
        <!--
            A definite height, not a maximum. The grid's scroller is a flex child that sizes itself to
            `100%` of this, and a percentage cannot resolve against a `max-height` — so with a
            shortlist it looked fine and with seventeen hundred icons the grid ran straight out of the
            bottom of the dialog. It also keeps the box from resizing under the pointer as you type.
        -->
        <DialogContent class="z-[60] flex h-[70vh] flex-col gap-4 sm:max-w-md" data-testid="icon-picker">
            <DialogHeader>
                <DialogTitle>Change icon</DialogTitle>
                <DialogDescription> Pick the icon for {{ subject?.trim() || "this" }}. </DialogDescription>
            </DialogHeader>

            <Input
                v-model="term"
                placeholder="Filter icons"
                aria-label="Filter icons"
                data-testid="icon-picker-filter"
            />

            <ScrollArea ref="area" class="min-h-0 flex-1">
                <!-- Room for the 3px focus ring, which the top row and the left column would
                     otherwise lose to the scroll box's edge. See `ConfigureContainerDialog`. -->
                <div class="flex flex-col gap-3 pt-1 pr-3 pb-1 pl-1">
                    <div class="grid grid-cols-[repeat(auto-fill,2.25rem)] justify-between gap-1">
                        <button
                            v-tooltip="'No icon'"
                            type="button"
                            :class="
                                cn(
                                    'flex size-9 items-center justify-center rounded-md text-muted-foreground',
                                    'hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent',
                                    icon === null && 'bg-accent text-accent-foreground'
                                )
                            "
                            aria-label="No icon"
                            data-testid="icon-picker-none"
                            @click="choose(null)"
                        >
                            <Ban class="size-4" />
                        </button>

                        <button
                            v-for="name in opening"
                            :key="name"
                            v-tooltip="label(name)"
                            type="button"
                            :class="tile(name)"
                            :aria-label="label(name)"
                            data-testid="icon-picker-option"
                            :data-icon="name"
                            @click="choose(name)"
                        >
                            <component :is="resolveIcon(name)" class="size-4" />
                        </button>
                    </div>

                    <!-- The line between "here are some" and "here are all of them". It carries the
                         count, because the difference between 60 icons and 1700 is the answer to
                         "is the one I want in here". -->
                    <div
                        v-if="opening.length > 0 && rest.length > 0"
                        class="flex items-center gap-2 text-xs text-muted-foreground"
                    >
                        <span>All {{ rest.length + opening.length }} icons</span>
                        <span class="h-px flex-1 bg-border" />
                    </div>

                    <div class="grid grid-cols-[repeat(auto-fill,2.25rem)] justify-between gap-1">
                        <button
                            v-for="name in shown"
                            :key="name"
                            v-tooltip="label(name)"
                            type="button"
                            :class="tile(name)"
                            :aria-label="label(name)"
                            data-testid="icon-picker-option"
                            :data-icon="name"
                            @click="choose(name)"
                        >
                            <component :is="resolveIcon(name)" class="size-4" />
                        </button>
                    </div>

                    <!-- Grows the grid when it comes into view; nothing is drawn here. -->
                    <div ref="sentinel" aria-hidden="true" data-testid="icon-picker-more" />
                </div>

                <p
                    v-if="opening.length === 0 && rest.length === 0"
                    class="px-2 py-6 text-center text-sm text-muted-foreground"
                >
                    {{ all.length === 0 ? "Loading icons…" : "No icon matches." }}
                </p>
            </ScrollArea>
        </DialogContent>
    </Dialog>
</template>
