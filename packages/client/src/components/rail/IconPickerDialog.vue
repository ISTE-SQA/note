<script setup lang="ts">
import { vTooltip } from "@/state/tooltip";
import { ensureIcons, resolveIcon } from "@/components/sidebar/icons";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { cn } from "@/lib/utils";
import { Ban } from "@lucide/vue";
import { computed, ref, watch } from "vue";

/**
 * "Change icon" for a view group (Note.md §6.1).
 *
 * A view group's icon is a lucide *name* on the wire, exactly like a container's, so this picker
 * offers names and resolves them through `sidebar/icons.ts` — the one registry the shell has. The
 * candidate list below is a shortlist for a human to scan, not a second registry: anything
 * `resolveIcon` can resolve stays valid, and a name that arrives from elsewhere still renders.
 */
const props = defineProps<{ open: boolean; icon: string | null; groupName?: string }>();
const emit = defineEmits<{ "update:open": [value: boolean]; select: [icon: string | null] }>();

/**
 * A shortlist, chosen to cover the kinds of work a saved layout tends to be named after. All 1600
 * lucide icons in a grid is a search problem, not a picker.
 */
const candidates = [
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

watch(
    () => props.open,
    (isOpen) => {
        if (isOpen) {
            term.value = "";
            // The icon set is a lazy chunk; without this the grid renders 66 fallback files.
            ensureIcons();
        }
    },
    { immediate: true }
);

const shown = computed(() => {
    const needle = term.value.trim().toLowerCase();
    return needle === "" ? candidates : candidates.filter((name) => name.includes(needle));
});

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
        <DialogContent class="flex max-h-[70vh] flex-col gap-4 sm:max-w-md" data-testid="icon-picker">
            <DialogHeader>
                <DialogTitle>Change icon</DialogTitle>
                <DialogDescription> Pick the icon for {{ groupName?.trim() || "this view group" }}. </DialogDescription>
            </DialogHeader>

            <Input
                v-model="term"
                placeholder="Filter icons"
                aria-label="Filter icons"
                data-testid="icon-picker-filter"
            />

            <ScrollArea class="min-h-0 flex-1">
                <div class="grid grid-cols-8 gap-1 pr-3">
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
                        v-for="name in shown"
                        :key="name"
                        v-tooltip="label(name)"
                        type="button"
                        :class="
                            cn(
                                'flex size-9 items-center justify-center rounded-md',
                                'hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent',
                                icon === name && 'bg-primary text-primary-foreground'
                            )
                        "
                        :aria-label="label(name)"
                        data-testid="icon-picker-option"
                        :data-icon="name"
                        @click="choose(name)"
                    >
                        <component :is="resolveIcon(name)" class="size-4" />
                    </button>
                </div>

                <p v-if="shown.length === 0" class="px-2 py-6 text-center text-sm text-muted-foreground">
                    No icon matches.
                </p>
            </ScrollArea>
        </DialogContent>
    </Dialog>
</template>
