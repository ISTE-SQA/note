<script setup lang="ts">
import ContainerQuickPick from "@/components/ContainerQuickPick.vue";
import FilterBadge from "@/components/search/FilterBadge.vue";
import { ensureIcons, typeIcon } from "@/components/sidebar/icons";
import { Button } from "@note/ui/button";
import { Input } from "@note/ui/input";
import { Label } from "@note/ui/label";
import { ScrollArea } from "@note/ui/scroll-area";
import { cn } from "@note/ui/lib/utils";
import { containersById, ensureContainer } from "@/state/containers";
import { containerTypes, ensureContainerTypes } from "@/state/search";
import { Check, Search } from "@lucide/vue";
import { computed, onMounted, ref, watch } from "vue";

/**
 * The filters the palette has no room for (Note.md §3.6): container type, a subtree, a date range.
 *
 * A row of pills, each opening its own menu — volz-tool's filter bar — rather than the panel of type
 * chips and bare date fields this used to be. The panel was honest and about a third of the start page
 * tall, and most of that height was spent naming filters nobody was using. A pill says what it filters
 * when it is off, says what it is set to when it is on, and keeps the menu out of the way in between.
 *
 * They are `defineModel` bindings rather than one mutated object because the controller owns the filter
 * state and a component that writes into its parent's reactive prop makes it impossible to see, from
 * the parent, what changed.
 */
const types = defineModel<string[]>("types", { required: true });
const containerId = defineModel<string | undefined>("containerId");
const from = defineModel<string | undefined>("from");
const to = defineModel<string | undefined>("to");

/**
 * Which pills to draw. All three, unless a surface has no use for one.
 *
 * The container search panel (ADR 0059) is the caller that asked: it is *already* scoped to the
 * container it is attached to, so an "Inside" pill there would be a second answer to a question
 * nobody asked twice — and one that could contradict the panel's own scope.
 */
const props = withDefaults(defineProps<{ pills?: ("type" | "changed" | "inside")[] }>(), {
    pills: () => ["type", "changed", "inside"]
});

const shows = computed(() => new Set(props.pills));

onMounted(() => {
    ensureIcons();
    void ensureContainerTypes();
});

// --- type ---------------------------------------------------------------------------------------

const available = computed(() =>
    [...containerTypes.value].sort((left, right) => left.label.localeCompare(right.label))
);

const active = computed(() => new Set(types.value));

function toggleType(type: string): void {
    types.value = active.value.has(type) ? types.value.filter((entry) => entry !== type) : [...types.value, type];
}

/**
 * **The type list is searched, not scrolled.** There are more than thirty types once the plugins are
 * installed, and finding "Mail message" by eye in an alphabetical column of them is slower than typing
 * three letters of it. The field takes the caret when the menu opens (`data-autofocus`, see
 * `FilterBadge`), Enter toggles the highlighted row and the arrows move it — the menu stays open, since
 * picking two types is as ordinary as picking one.
 */
const typeQuery = ref("");
const typeCursor = ref(0);

const shownTypes = computed(() => {
    const needle = typeQuery.value.trim().toLowerCase();
    if (!needle) {
        return available.value;
    }
    return available.value.filter(
        (descriptor) =>
            descriptor.label.toLowerCase().includes(needle) || descriptor.type.toLowerCase().includes(needle)
    );
});

watch(typeQuery, () => (typeCursor.value = 0));

function onTypeKeydown(event: KeyboardEvent): void {
    const count = shownTypes.value.length;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        if (count > 0) {
            typeCursor.value = (typeCursor.value + (event.key === "ArrowDown" ? 1 : count - 1)) % count;
        }
        return;
    }
    if (event.key === "Enter") {
        event.preventDefault();
        const descriptor = shownTypes.value[typeCursor.value];
        if (descriptor) {
            toggleType(descriptor.type);
        }
    }
}

/** The labels of the chosen types, which is what the pill says instead of its own name. */
const typeChips = computed(() =>
    types.value.map((type) => available.value.find((descriptor) => descriptor.type === type)?.label ?? type)
);

// --- changed ------------------------------------------------------------------------------------

const day = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

/** `yyyy-mm-dd` as the date inputs and the query want it, in the reader's own timezone. */
function isoDay(date: Date): string {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function label(value: string): string {
    const parsed = new Date(`${value}T00:00:00`);
    return Number.isNaN(parsed.getTime()) ? value : day.format(parsed);
}

const dateChips = computed(() => {
    if (from.value && to.value) {
        return [from.value === to.value ? label(from.value) : `${label(from.value)} – ${label(to.value)}`];
    }
    if (from.value) {
        return [`after ${label(from.value)}`];
    }
    if (to.value) {
        return [`before ${label(to.value)}`];
    }
    return [];
});

/**
 * The ranges people actually mean. "Changed in the last week" is a question; "changed after the third"
 * is that question already translated, and translating it is what a date field makes the user do.
 */
const quickRanges: { label: string; days: number }[] = [
    { label: "Today", days: 0 },
    { label: "Last 7 days", days: 7 },
    { label: "Last 30 days", days: 30 },
    { label: "Last year", days: 365 }
];

function pickRange(days: number): void {
    const start = new Date();
    start.setDate(start.getDate() - days);
    from.value = isoDay(start);
    to.value = undefined;
}

function clearDates(): void {
    from.value = undefined;
    to.value = undefined;
}

// --- inside -------------------------------------------------------------------------------------

const insideOpen = ref(false);
const subtreeTitle = ref<string>();

watch(
    containerId,
    (id) => {
        subtreeTitle.value = id ? (containersById.get(id)?.title ?? "…") : undefined;
        if (!id) {
            return;
        }
        // The subtree may arrive from a seeded search, in which case nothing has ever loaded it. A
        // failure is left to the search itself, which answers the same question authoritatively.
        void ensureContainer(id)
            .then((container) => {
                if (containerId.value === id) {
                    subtreeTitle.value = container.title || "Untitled";
                }
            })
            .catch(() => {
                subtreeTitle.value = "Unknown container";
            });
    },
    { immediate: true }
);

const insideChips = computed(() => (subtreeTitle.value ? [subtreeTitle.value] : []));

function chooseSubtree(id: string): void {
    containerId.value = id;
    insideOpen.value = false;
}
</script>

<template>
    <div class="flex flex-wrap items-center gap-1.5" data-testid="search-filters">
        <FilterBadge
            v-if="shows.has('type')"
            label="Type"
            :chips="typeChips"
            menu-class="w-56 p-1"
            testid="filter-type"
            @clear="types = []"
        >
            <!--
                The cap is on the *viewport*, not on the ScrollArea around it: the viewport is
                `size-full`, so a `max-height` on the root leaves its 100% resolving against an auto
                height and it takes the *content's* — 33 types in a 288px box, never scrolling, with
                nothing above it clipping the overflow either. It spilled 763px down the page.
                `--reka-popover-content-available-height` is floating-ui's own number for the room
                below the pill, less this menu's `p-1` and its two borders.
            -->
            <div class="flex items-center gap-2 border-b px-2 pb-1.5 pt-0.5">
                <Search class="size-4 shrink-0 opacity-50" aria-hidden="true" />
                <input
                    v-model="typeQuery"
                    type="text"
                    autocomplete="off"
                    spellcheck="false"
                    placeholder="Search types"
                    aria-label="Search types"
                    data-testid="search-type-input"
                    data-autofocus
                    class="h-7 min-w-0 flex-1 bg-transparent text-sm outline-hidden placeholder:text-muted-foreground"
                    @keydown="onTypeKeydown"
                />
            </div>
            <!-- The field above takes its row out of the room the list may use: 2.5rem less. -->
            <ScrollArea
                class="pt-1 [&>[data-slot=scroll-area-viewport]]:max-h-[min(18rem,calc(var(--reka-popover-content-available-height)-3.125rem))]"
            >
                <div class="flex flex-col">
                    <button
                        v-for="(descriptor, index) in shownTypes"
                        :key="descriptor.type"
                        type="button"
                        tabindex="-1"
                        :class="
                            cn(
                                'flex items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm',
                                'hover:bg-accent hover:text-accent-foreground',
                                index === typeCursor && typeQuery.trim() !== '' && 'bg-accent text-accent-foreground'
                            )
                        "
                        :aria-pressed="active.has(descriptor.type)"
                        :data-testid="`search-type-${descriptor.type}`"
                        @click="toggleType(descriptor.type)"
                        @mousemove="typeCursor = index"
                    >
                        <component :is="typeIcon(descriptor)" class="size-4 shrink-0 text-muted-foreground" />
                        <span class="flex-1 truncate">{{ descriptor.label }}</span>
                        <Check v-if="active.has(descriptor.type)" class="size-4 shrink-0 text-brand" />
                    </button>
                    <p v-if="available.length === 0" class="px-2 py-1.5 text-sm text-muted-foreground">
                        No container types yet.
                    </p>
                    <p
                        v-else-if="shownTypes.length === 0"
                        class="px-2 py-1.5 text-sm text-muted-foreground"
                        data-testid="search-type-empty"
                    >
                        No type matches.
                    </p>
                </div>
            </ScrollArea>
        </FilterBadge>

        <FilterBadge
            v-if="shows.has('changed')"
            label="Changed"
            :chips="dateChips"
            menu-class="w-[23rem] p-3"
            testid="filter-changed"
            @clear="clearDates"
        >
            <div class="flex flex-col gap-3">
                <div class="flex flex-wrap gap-1.5">
                    <Button
                        v-for="range in quickRanges"
                        :key="range.label"
                        variant="outline"
                        size="sm"
                        class="h-7 rounded-full text-xs"
                        @click="pickRange(range.days)"
                    >
                        {{ range.label }}
                    </Button>
                </div>

                <!--
                    A native date field will not shrink below the width of `mm/dd/yyyy` and its
                    picker button — 158px here, in every locale — and `flex-1` cannot make it, since
                    a flex item's automatic minimum is its content. Two of them in a `w-72` menu drew
                    49px past the right edge. So the menu is wide enough to hold both, and they wrap
                    rather than overflow if it is ever squeezed narrower than that.
                -->
                <div class="flex flex-wrap items-end gap-2">
                    <div class="flex min-w-40 flex-1 flex-col gap-1">
                        <Label class="text-xs text-muted-foreground" for="search-from">After</Label>
                        <Input
                            id="search-from"
                            :model-value="from ?? ''"
                            type="date"
                            class="h-8"
                            data-testid="search-from"
                            @update:model-value="from = String($event) || undefined"
                        />
                    </div>
                    <div class="flex min-w-40 flex-1 flex-col gap-1">
                        <Label class="text-xs text-muted-foreground" for="search-to">Before</Label>
                        <Input
                            id="search-to"
                            :model-value="to ?? ''"
                            type="date"
                            class="h-8"
                            data-testid="search-to"
                            @update:model-value="to = String($event) || undefined"
                        />
                    </div>
                </div>
            </div>
        </FilterBadge>

        <!-- The subtree, picked out of the tree it lives in rather than named. -->
        <FilterBadge
            v-if="shows.has('inside')"
            v-model:open="insideOpen"
            label="Inside"
            :chips="insideChips"
            menu-class="w-[22rem] overflow-hidden p-0"
            testid="filter-inside"
            @clear="containerId = undefined"
        >
            <ContainerQuickPick
                variant="inline"
                placeholder="Search, or type a path"
                @pick="chooseSubtree"
                @close="insideOpen = false"
            />
        </FilterBadge>
    </div>
</template>
