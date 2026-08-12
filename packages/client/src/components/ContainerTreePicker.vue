<script setup lang="ts">
import SearchSnippet from "@/components/search/SearchSnippet.vue";
import { ensureIcons, resolveIcon } from "@/components/sidebar/icons";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { cn } from "@/lib/utils";
import {
    childrenOf,
    containersById,
    ensureChildren,
    isExpandable,
    loadRoots,
    loadingChildren,
    topLevel,
    topLevelPending
} from "@/state/containers";
import { createSearchController, describeContainerType, ensureContainerTypes } from "@/state/search";
import type { Container } from "@note/protocol";
import { ChevronRight, Loader2 } from "@lucide/vue";
import { computed, onBeforeUnmount, onMounted, reactive, ref, useTemplateRef, type Component } from "vue";

/**
 * Choosing a container by **browsing** it, with search as the shortcut rather than the only way in.
 *
 * The picker used to be a search box over a flat list, which is the right shape for "I know what it
 * is called" and the wrong one for every other question — "which of my three folders called Notes",
 * "what is actually in Projects", "the directory I made a minute ago and have not named well". A tree
 * answers those by showing the structure the user built; the box above it is still there, and takes
 * over the moment anything is typed, because the index reaches further than the tree ever will.
 *
 * Expansion is local state, not `state/containers`'s `expanded`. Two trees on screen at once — this
 * one and the sidebar behind it — must be able to be open in different places, or opening a folder
 * here would rearrange the window underneath.
 */
const props = defineProps<{
    /** Types that may be chosen. Others are still shown and still expand — they are the way in. */
    types?: string[];
    /** Fills the height it is given rather than sizing to its content: the dialog wants that. */
    fill?: boolean;
}>();

const emit = defineEmits<{ pick: [containerId: string] }>();

const controller = createSearchController({ limit: 25 });
const { term, hits, status } = controller;

const open = reactive(new Set<string>());
/** The row the keyboard or the pointer is on, so a click target is obvious before it is clicked. */
const active = ref<string | undefined>(undefined);

onMounted(() => {
    ensureIcons();
    void ensureContainerTypes();
    void loadRoots();
    // The types the caller will accept are the index's `type` filter as well as the tree's rule, so a
    // search cannot offer what a browse would refuse.
    controller.filters.types = [...(props.types ?? [])];
});

onBeforeUnmount(() => {
    controller.dispose();
});

const searching = computed(() => term.value.trim().length > 0);

function selectable(type: string): boolean {
    return !props.types || props.types.length === 0 || props.types.includes(type);
}

function toggle(container: Container): void {
    if (open.has(container.id)) {
        open.delete(container.id);
        return;
    }
    open.add(container.id);
    void ensureChildren(container.id);
}

function choose(containerId: string): void {
    emit("pick", containerId);
}

function iconOf(container: { icon: string | null; type: string }): Component {
    return resolveIcon(container.icon ?? describeContainerType(container.type)?.icon);
}

/** The rows of the tree, flattened, so one loop renders every level and the indent is a number. */
interface Row {
    container: Container;
    depth: number;
}

const rows = computed<Row[]>(() => {
    const list: Row[] = [];
    const walk = (containers: readonly Container[], depth: number): void => {
        // Deep enough for any tree somebody navigates by eye, and a bound rather than trust: the
        // parent links come from a cache the server maintains, not from this component.
        if (depth > 12) {
            return;
        }
        for (const container of containers) {
            list.push({ container, depth });
            if (open.has(container.id)) {
                walk(childrenOf(container.id), depth + 1);
            }
        }
    };
    walk(topLevel.value, 0);
    return list;
});

/** One row of the search half, from either source. */
interface Result {
    id: string;
    title: string;
    path: string;
    icon: string | null;
    type: string;
    snippet?: string;
}

/**
 * The index, plus whatever the loaded tree matches by title.
 *
 * The second half is not redundant. Indexing is asynchronous, so a container created a moment ago is
 * findable in the tree before it is findable in the index — and the cache answers before the debounce
 * has even fired, which is the difference between a list that appears and a list that arrives.
 */
const results = computed<Result[]>(() => {
    const indexed: Result[] = hits.value.map((hit) => ({
        id: hit.containerId,
        title: hit.title,
        path: hit.path.map((entry) => entry.title).join(" / "),
        icon: hit.icon,
        type: hit.type,
        snippet: hit.snippet
    }));

    const needle = term.value.trim().toLowerCase();
    const seen = new Set(indexed.map((result) => result.id));
    const local = [...containersById.values()]
        .filter((container) => !seen.has(container.id) && container.title.toLowerCase().includes(needle))
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
        .map((container) => ({
            id: container.id,
            title: container.title,
            path: pathOf(container),
            icon: container.icon,
            type: container.type
        }));
    return [...indexed, ...local].slice(0, 100);
});

/** The chain of titles above a container, so two things called "Notes" can be told apart. */
function pathOf(container: Container): string {
    const parts: string[] = [];
    let parent = container.parentId ? containersById.get(container.parentId) : undefined;
    // Bounded rather than trusting the data: the cycle check lives on the server, not in this cache.
    for (let depth = 0; parent && depth < 16; depth += 1) {
        parts.unshift(parent.title);
        parent = parent.parentId ? containersById.get(parent.parentId) : undefined;
    }
    return parts.join(" / ");
}

const box = useTemplateRef<InstanceType<typeof Input>>("box");

defineExpose({
    focus: (): void => (box.value?.$el as HTMLInputElement | undefined)?.focus()
});
</script>

<template>
    <div :class="cn('flex flex-col gap-2', fill && 'min-h-0 flex-1')">
        <Input
            ref="box"
            v-model="term"
            placeholder="Search, or browse below"
            aria-label="Search containers"
            data-testid="picker-input"
        />

        <ScrollArea :class="cn('min-h-0', fill ? 'flex-1' : 'h-64')">
            <!-- Browsing. The chevron opens a level; the row itself picks, which is the sidebar's
                 idiom minus the part where a structural container's whole row expands — here, a
                 directory is usually the thing being chosen. -->
            <ul v-if="!searching" class="flex flex-col gap-0.5 pr-3" data-testid="picker-tree">
                <li v-for="row in rows" :key="row.container.id">
                    <div
                        :class="
                            cn(
                                'flex items-center gap-1 rounded-md pr-1 text-sm',
                                active === row.container.id && 'bg-accent/60'
                            )
                        "
                        :style="{ paddingLeft: `${row.depth * 0.875}rem` }"
                        @pointerenter="active = row.container.id"
                    >
                        <button
                            v-if="isExpandable(row.container)"
                            type="button"
                            class="flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent"
                            :aria-label="open.has(row.container.id) ? 'Collapse' : 'Expand'"
                            :aria-expanded="open.has(row.container.id)"
                            data-testid="picker-expander"
                            @click="toggle(row.container)"
                        >
                            <Loader2 v-if="loadingChildren.has(row.container.id)" class="size-3.5 animate-spin" />
                            <ChevronRight
                                v-else
                                class="size-4 transition-transform"
                                :class="open.has(row.container.id) && 'rotate-90'"
                            />
                        </button>
                        <span v-else class="size-5 shrink-0" aria-hidden="true" />

                        <button
                            type="button"
                            :class="
                                cn(
                                    'flex min-w-0 flex-1 items-center gap-2 rounded-md px-1.5 py-1 text-left',
                                    selectable(row.container.type)
                                        ? 'hover:bg-accent hover:text-accent-foreground'
                                        : 'cursor-default text-muted-foreground'
                                )
                            "
                            :disabled="!selectable(row.container.type)"
                            data-slot="picker-option"
                            data-testid="picker-option"
                            :data-container-id="row.container.id"
                            @click="choose(row.container.id)"
                        >
                            <component :is="iconOf(row.container)" class="size-4 shrink-0 text-muted-foreground" />
                            <span class="truncate">{{ row.container.title || "Untitled" }}</span>
                        </button>
                    </div>
                </li>

                <li v-if="topLevelPending" class="px-2 py-6 text-center text-sm text-muted-foreground">
                    <Loader2 class="mx-auto size-4 animate-spin" />
                </li>
                <li
                    v-else-if="rows.length === 0"
                    class="px-2 py-6 text-center text-sm text-muted-foreground"
                    data-testid="picker-empty"
                >
                    Nothing here yet.
                </li>
            </ul>

            <!-- Searching. The index, which reaches into branches the tree has never loaded. -->
            <ul v-else class="flex flex-col gap-0.5 pr-3" data-testid="picker-results">
                <li v-for="result in results" :key="result.id">
                    <button
                        type="button"
                        class="flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent hover:text-accent-foreground"
                        :disabled="!selectable(result.type)"
                        data-slot="picker-option"
                        data-testid="picker-option"
                        :data-container-id="result.id"
                        @click="choose(result.id)"
                    >
                        <component :is="iconOf(result)" class="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                        <span class="flex min-w-0 flex-col">
                            <span class="truncate font-medium">{{ result.title || "Untitled" }}</span>
                            <span v-if="result.path" class="truncate text-xs text-muted-foreground">
                                {{ result.path }}
                            </span>
                            <SearchSnippet
                                v-if="result.snippet"
                                :text="result.snippet"
                                class="line-clamp-1 text-xs text-muted-foreground"
                            />
                        </span>
                    </button>
                </li>
                <li
                    v-if="results.length === 0 && status !== 'loading'"
                    class="px-2 py-6 text-center text-sm text-muted-foreground"
                    data-testid="picker-empty"
                >
                    Nothing matches.
                </li>
            </ul>
        </ScrollArea>
    </div>
</template>
